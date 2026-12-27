package agents

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// The names are written the way the apps list them.
func TestSmallModelOfEachApp(t *testing.T) {
	const luna = "gpt-6-luna[context=272k,reasoning=medium,fast=false]"
	for name, tc := range map[string]struct {
		models string
		want   string
	}{
		"Claude Code":  {"opus fable sonnet haiku", "haiku"},
		"Codex":        {"gpt-6.3-astra gpt-6.2-sol gpt-5.6-luna gpt-6-luna", "gpt-6-luna"},
		"Cursor":       {"default[] composer-2.5[fast=true] claude-haiku-5-5[thinking=true] gpt-5.6-luna[reasoning=medium] " + luna, luna},
		"Antigravity":  {"gemini-4-neon gemini-4-carbon gemini-4-hydrogen gemini-helium gemini-pro-orchestrator", "gemini-helium"},
		"Copilot":      {"gpt-6.2-sol claude-haiku-4.5 claude-haiku-5.5 gpt-5.4-nano mai-code-2-flash", "claude-haiku-5.5"},
		"with a date":  {"claude-haiku-4-5-20251001 claude-haiku-5-5", "claude-haiku-5-5"},
		"older models": {"gemini-3.1-pro gemini-3.8-flash gemini-3.5-flash deepseek-v41-flash-1017", "gemini-3.8-flash"},
		"none":         {"gpt-6.3-astra minimax-m3 lunaris-1", ""},
	} {
		if got, err := (modelCatalog{Models: strings.Fields(tc.models)}).quickModel("", ""); err != nil || got != tc.want {
			t.Error(name, got)
		}
	}
	for levels, want := range map[string]string{"none minimal low high": "low", "minimal high": "minimal", "none medium": "none", "high max": "", "": ""} {
		if got := light(strings.Fields(levels)); got != want {
			t.Error(levels, got)
		}
	}
	if got := strings.Join(Request{Once: true, Quick: true}.claudeModel(false), " "); got != "--model haiku --effort low" {
		t.Error(got)
	}
}

func TestDraftModelsInTheCatalog(t *testing.T) {
	claude := modelCatalog{Models: []string{"claude-haiku-4-5", "haiku", "opus"}}
	if got := claude.latestSmall(claudeID); !slices.Equal(got, []string{"haiku"}) {
		t.Fatal(got)
	}
	app := App{ID: "cursor", Binding: "private"}
	for _, id := range strings.Fields("gpt-6.3-astra[] claude-haiku-4-5[] claude-haiku-5-5[] gemini-helium[] gpt-5.6-luna[] gpt-6-luna[fast=true] gpt-6-luna[fast=false]") {
		app.addModel(id, "")
	}
	app.ModelLabels = map[string]string{"gpt-6-luna[fast=true]": "GPT-6 Luna"}
	raw, err := json.Marshal(app)
	var menu struct {
		ID          string
		Models      []string
		DraftModels []draftModel
	}
	want := []draftModel{{"gpt-6-luna", "GPT-6 Luna"}, {"claude-haiku-5-5", "claude-haiku-5-5"}, {"gemini-helium", "gemini-helium"}}
	if err != nil || json.Unmarshal(raw, &menu) != nil || menu.ID != app.ID || !slices.Equal(menu.Models, app.Models) ||
		!slices.Equal(menu.DraftModels, want) || strings.Contains(string(raw), "private") {
		t.Fatal(string(raw), err)
	}
	for _, stale := range []string{"gpt-5.6-luna", "claude-haiku-4-5", "gpt-6.3-astra", "gemini-4-hydrogen"} {
		if _, err := app.quickModel(app.ID, stale); err != ErrNoSmallModel {
			t.Error(stale, err)
		}
	}
	if got, err := app.quickModel(app.ID, "claude-haiku-5-5"); err != nil || got != "claude-haiku-5-5[]" {
		t.Fatal(got, err)
	}
	if got := (Request{Quick: true, Model: "claude-haiku-5-5"}).claudeModel(false); strings.Join(got, " ") != "--model claude-haiku-5-5 --effort low" {
		t.Fatal(got)
	}
}

func TestQuickAnswerOverACP(t *testing.T) {
	const (
		neon   = `{"sessionId":"scope","configOptions":[{"id":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon"},{"value":"gemini-helium"}]},{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"high"}]}]}`
		legacy = `{"sessionId":"scope","models":{"currentModelId":"gpt-6.2-sol","availableModels":[{"modelId":"gpt-6.2-sol"},{"modelId":"claude-haiku-5.5"}]}}`
	)
	helium := strings.Replace(neon, `"currentValue":"gemini-4-neon"`, `"currentValue":"gemini-helium"`, 1)
	low := strings.NewReplacer(`"currentValue":"high"`, `"currentValue":"low"`)
	alone := strings.Replace(neon, `,{"value":"gemini-helium"}`, "", 1)
	for name, tc := range map[string]struct {
		app, chosen, state string
		replies            []string
		want               string
		err                error
	}{
		"second family":          {"antigravity", "gemini-helium", strings.Replace(neon, `{"value":"gemini-4-neon"}`, `{"value":"gemini-4-neon"},{"value":"gpt-6-luna"}`, 1), []string{acpReply(1, helium), acpReply(2, low.Replace(helium))}, "model=gemini-helium thought_level=low", nil},
		"no longer offered":      {"antigravity", "gemini-helium", alone, nil, "", ErrNoSmallModel},
		"a model and a level":    {"antigravity", "", neon, []string{acpReply(1, helium), acpReply(2, low.Replace(helium))}, "model=gemini-helium thought_level=low", nil},
		"chosen the last time":   {"cursor", "", low.Replace(helium), nil, "", nil},
		"no small model":         {"antigravity", "", alone, []string{acpReply(1, low.Replace(alone))}, "thought_level=low", nil},
		"models without options": {"copilot", "", legacy, []string{acpReply(1, `{}`)}, "claude-haiku-5.5", nil},
		"the level is refused":   {"antigravity", "", neon, []string{acpReply(1, helium), `{"jsonrpc":"2.0","id":2,"error":{"code":-32603}}`}, "model=gemini-helium thought_level=low", nil},
		"closed to the account":  {"antigravity", "", neon, []string{`{"jsonrpc":"2.0","id":1,"error":{"code":-32603}}`}, "model=gemini-helium", ErrNoSmallModel},
	} {
		s, sent := acpTranscript(tc.app, tc.replies...)
		s.id = "scope"
		s.req = Request{Once: true, Quick: true, Model: tc.chosen, current: func() bool { return true }}
		var state acpSettings
		if err := json.Unmarshal([]byte(tc.state), &state); err != nil {
			t.Fatal(err)
		}
		if err := s.configure(t.Context(), state); err != tc.err {
			t.Error(name, err)
		}
		var changes []string
		for line := range strings.Lines(sent.String()) {
			var msg struct {
				Params struct{ ConfigID, Value, ModelID string }
			}
			if json.Unmarshal([]byte(line), &msg) != nil {
				t.Fatal(line)
			}
			if p := msg.Params; p.ModelID != "" {
				changes = append(changes, p.ModelID)
			} else {
				changes = append(changes, p.ConfigID+"="+p.Value)
			}
		}
		if got := strings.Join(changes, " "); got != tc.want {
			t.Error(name, got)
		}
	}
}

// A session that opened before there was a request has to learn the words last, and
// only if it still has the same account.
func TestASessionWaitsForTheWords(t *testing.T) {
	const thread = "d09948e4-4709-4f83-8810-77aedb25fa18"
	stopped := errors.New("The person closed the window.")
	for name, tc := range map[string]struct {
		words string
		err   error
		moved bool
		want  error
	}{
		"written":                      {words: "Fix the export"},
		"another account by that time": {words: "Fix the export", moved: true, want: accountChanged},
		"nothing written":              {words: " \n", want: invalid},
		"no request came":              {err: stopped, want: stopped},
	} {
		t.Run(name, func(t *testing.T) {
			out, moved := new(output), false
			s := session{cmd: &exec.Cmd{Dir: "/empty"}, in: out, out: bufio.NewScanner(strings.NewReader(strings.Join([]string{
				`{"id":1,"result":{"thread":{"id":"` + thread + `"}}}`,
				`{"id":2,"result":{"turn":{"id":"turn"}}}`,
				`{"method":"turn/completed","params":{"threadId":"` + thread + `","turn":{"id":"turn","status":"completed"}}}`,
			}, "\n")))}
			req := Request{Agent: "codex", Once: true, current: func() bool { return !moved }}
			req.Words = func(context.Context) (string, []Picture, error) {
				if sent := out.String(); !strings.Contains(sent, "thread/start") || strings.Contains(sent, "turn/start") {
					t.Error("asked for the words too early or too late", sent)
				}
				moved = tc.moved
				return tc.words, []Picture{{"image/png", []byte("one")}}, tc.err
			}
			told := false
			err := s.run(t.Context(), req, nil, "key", func(ev Event) { told = told || ev.Kind == "session" })
			sent, seen := strings.Contains(out.String(), "Fix the export"), strings.Contains(out.String(), "data:image/png;base64,b25l")
			if err != tc.want || sent != (tc.want == nil) || seen != sent || told != sent {
				t.Fatal(err, sent, seen, told)
			}
		})
	}
}

// Cursor writes the model of each session into its settings and opens the next one
// with it. The chats must not notice the model of a draft.
func TestCursorDraftLeavesTheSettingsOfTheChatsAlone(t *testing.T) {
	const chats = `{"authInfo":{"userId":7},"selectedModel":{"modelId":"grok-4.7"}}`
	profile, others := temp(t), temp(t)
	for _, dir := range []string{profile, others} {
		if os.Mkdir(filepath.Join(dir, ".cursor"), 0700) != nil || os.WriteFile(filepath.Join(dir, ".cursor", cursorConfig), []byte(chats), 0600) != nil {
			t.Fatal("cannot write the settings")
		}
	}
	open := func(dir string, quick bool) (providerSpec, string) {
		t.Helper()
		p, scratch := providers["cursor"], temp(t)
		if err := p.ownSettings(dir, scratch, quick); err != nil {
			t.Fatal(err)
		}
		if _, env := p.prepare("/node", dir, nil); !slices.Contains(env, "CURSOR_CONFIG_DIR="+scratch) {
			t.Fatal("the session has the settings of the chats", env)
		}
		raw, err := os.ReadFile(filepath.Join(scratch, cursorConfig))
		var saved struct {
			AuthInfo      struct{ UserID int }
			SelectedModel struct{ ModelID string }
		}
		if err != nil || json.Unmarshal(raw, &saved) != nil || saved.AuthInfo.UserID != 7 {
			t.Fatal("the settings lost the account", string(raw), err)
		}
		return p, saved.SelectedModel.ModelID
	}
	p, model := open(profile, true)
	if model != "grok-4.7" {
		t.Fatal(model)
	}
	if os.WriteFile(filepath.Join(p.settings, cursorConfig), []byte(`{"selectedModel":{"modelId":"claude-haiku-5-5"}}`), 0600) != nil {
		t.Fatal("cannot choose a model")
	}
	p.keepSmall(profile)
	for _, tc := range []struct {
		dir   string
		quick bool
		want  string
	}{{profile, true, "claude-haiku-5-5"}, {profile, false, "grok-4.7"}, {others, true, "grok-4.7"}} {
		if _, model := open(tc.dir, tc.quick); model != tc.want {
			t.Fatal(tc, model)
		}
	}
	if raw, err := os.ReadFile(filepath.Join(profile, ".cursor", cursorConfig)); err != nil || string(raw) != chats {
		t.Fatal("changed the settings of the chats", string(raw), err)
	}
	if _, env := providers["cursor"].prepare("/node", profile, nil); !slices.Contains(env, "CURSOR_CONFIG_DIR="+profile+"/.cursor") {
		t.Fatal("a chat lost its settings", env)
	}
	fresh := providers["cursor"]
	if err := fresh.ownSettings(temp(t), temp(t), true); err != nil {
		t.Fatal("a profile without settings", err)
	}
}
