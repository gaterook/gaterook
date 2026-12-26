package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// hearing keeps the last request that the model of the main agent got.
type hearing struct {
	mu   sync.Mutex
	last string
}

// main reports whether the main agent asks. Its first message has this word, and no other
// agent hears it.
func (h *hearing) main(request string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !strings.Contains(request, "MAIN") {
		return false
	}
	h.last = request
	return true
}

// talks sends a message in each signed app. The agent uses a tool and a subagent, which uses
// the tool too, and everything that they say has the given word.
var talks = map[string]func(t *testing.T, req Request, emit func(Event), word string, h *hearing) error{
	"codex": func(t *testing.T, req Request, emit func(Event), word string, h *hearing) error {
		return signedCodexTurn(t.Context(), t, req, emit, func(input string) fields {
			main := h.main(input)
			switch {
			case codexOutput(input, "tool") == "":
				return codexScript("tool", `text(await tools.call_tool({connection: "db", tool: "`+word+`", arguments: {}}))`)
			case main && codexOutput(input, "spawn_agent") == "":
				return codexFunction("collaboration", "spawn_agent", fields{"task_name": word, "message": word, "fork_turns": "none"})
			case main && codexOutput(input, "wait_agent") == "":
				return codexFunction("collaboration", "wait_agent", fields{"timeout_ms": 10000})
			}
			return codexText(word + " answer")
		})
	},
	claudeID: func(t *testing.T, req Request, emit func(Event), word string, h *hearing) error {
		emit(Event{Kind: "session", Session: req.Session})
		_, turn := signedClaudeTurn(t, req.Profile, req, emit, func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			h.main(string(body))
			r.Body = io.NopCloser(bytes.NewReader(body))
			claudeModelStub(w, r, fields{"parts": []fields{{"type": "text", "text": word + " answer"},
				{"type": "tool_use", "name": "mcp__gaterook__call_tool", "input": fields{"tool": word}},
				{"type": "tool_use", "name": "Agent", "input": fields{"description": word, "prompt": "READ-" + word, "subagent_type": "general-purpose"}}}})
		})
		return ends(t, turn)
	},
	"antigravity": func(t *testing.T, req Request, emit func(Event), word string, h *hearing) error {
		return signedAntigravity(t, req, emit, func(body []byte) fields {
			switch main, results := h.main(string(body)), bytes.Count(body, []byte(`"functionResponse"`)); {
			case results == 0:
				return geminiCall("mcp_gaterook_call_tool", fields{"connection": "db", "tool": word, "arguments": fields{}, "toolSummary": word})
			case main && results == 1:
				return geminiCall("invoke_subagent", fields{"TypeName": "self", "Role": word, "Prompt": word})
			}
			return fields{"text": word + " answer"}
		})
	},
	"copilot": func(t *testing.T, req Request, emit func(Event), word string, h *hearing) error {
		return signedCopilot(t, req, emit, func(body []byte) fields {
			switch main, results := h.main(string(body)), bytes.Count(body, []byte(`"role":"tool"`)); {
			case results == 0:
				return openAICall("gaterook-call_tool", fields{"connection": "db", "tool": word, "arguments": fields{}})
			case main && results == 1:
				return openAICall("task", fields{"agent_type": "general-purpose", "name": word, "description": word, "prompt": word, "mode": "sync"})
			}
			return fields{"role": "assistant", "content": word + " answer"}
		})
	},
}

func openAICall(name string, args fields) fields {
	raw, _ := json.Marshal(args)
	return fields{"role": "assistant", "tool_calls": []fields{{"index": 0, "id": fmt.Sprint("call_", time.Now().UnixNano()), "type": "function", "function": fields{"name": name, "arguments": string(raw)}}}}
}

// signedCopilot sends one message through the signed CLI. It takes a model of one's own without
// an account, so a stub stands in for that and nothing leaves the computer.
func signedCopilot(t *testing.T, req Request, emit func(Event), model func(body []byte) fields) error {
	t.Helper()
	if os.Getenv("GATEROOK_TEST_ACP") != "1" {
		t.Skip("requires the signed Copilot CLI")
	}
	p := providers["copilot"]
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second+longCall)
	defer cancel()
	exe, err := p.resolve(ctx)
	if supplied := os.Getenv("GATEROOK_TEST_COPILOT"); supplied != "" {
		exe, err = filepath.EvalSymlinks(supplied)
	}
	if err != nil {
		t.Skip("requires the signed Copilot CLI: ", err)
	}
	if _, ok := p.verifyRunner(ctx, exe); !ok {
		t.Fatal("unverified CLI")
	}
	b, _, err := openBridge(ctx, req, nil)
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/v1/") {
			r.Host = b.address
			b.ServeHTTP(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		delta, reason := model(body), "stop"
		if delta["tool_calls"] != nil {
			reason = "tool_calls"
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, choice := range []fields{{"index": 0, "delta": delta}, {"index": 0, "delta": fields{}, "finish_reason": reason}} {
			raw, _ := json.Marshal(fields{"id": "c", "object": "chat.completion.chunk", "model": "stub", "choices": []fields{choice}})
			fmt.Fprintf(w, "data: %s\n\n", raw)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer front.Close()
	work, remove, err := p.scratch(req.Profile)
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	args, env := p.prepare(exe, req.Profile, p.args)
	running, stop := context.WithCancel(ctx)
	cmd, err := managedCmd(running, exe, req.Profile, work, nil, args, append(env, "COPILOT_OFFLINE=true", "COPILOT_MODEL=stub", "COPILOT_PROVIDER_TYPE=openai",
		"COPILOT_PROVIDER_BASE_URL="+front.URL+"/v1", "COPILOT_PROVIDER_API_KEY=made-up"), front.Listener.Addr().(*net.TCPAddr).Port, p.id)
	if err != nil {
		t.Fatal(err)
	}
	s, err := p.startACP(running, cmd, stop)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	s.req, s.emit, s.bridge = req, emit, b
	if _, err := s.open(ctx, work, front.URL+b.path, req.Session); err != nil {
		t.Fatal(err)
	}
	emit(Event{Kind: "session", Session: s.id})
	select {
	case <-b.ready(p.id):
	case <-ctx.Done():
		t.Fatal("the CLI never asked for the tools")
	}
	return s.converse(ctx, acpPrompt(req.Prompt, req.Pictures))
}

// Another version of an app can keep its conversations in another place. So each signed app has
// two of them here. One is deleted while the other one works, its words are searched for in the
// whole folder, and the other one goes on. What belongs to a conversation, such as its subagent,
// is never taken for left over. Cursor has no stand-in for its model.
func TestSignedAppsForgetAConversation(t *testing.T) {
	for id, talk := range talks {
		t.Run(id, func(t *testing.T) {
			t.Parallel()
			base, work := filepath.Join(temp(t), "codex"), temp(t)
			dir := privateProfile(id, base)
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if id == "codex" {
				write(t, dir+"/auth.json", madeUpKey)
			}
			// say returns what the model heard. Something can happen while the agent uses its tool.
			say := func(session *string, word, text string, meanwhile func()) string {
				t.Helper()
				var log report
				var once sync.Once
				req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
					once.Do(meanwhile)
					return word + strings.Repeat(" row", 100000), nil
				})
				req.Profile, req.Session, req.Prompt, req.Directories = dir, *session, "MAIN "+word+" "+text, []string{work}
				if *session == "" {
					req.Pictures = []Picture{testPicture(t)}
				}
				if id == claudeID && *session == "" {
					// Claude Code takes the identifier from GateRook.
					req.Session = map[string]string{"kestrel": goneChat, "heron": keptChat}[word]
				}
				var heard hearing
				if err := talk(t, req, func(e Event) {
					if e.Kind == "session" {
						*session = strings.TrimPrefix(e.Session, "key")
					}
					log.emit(e)
				}, word, &heard); err != nil {
					t.Fatal(word, text, err, log.main)
				}
				if text == "begins" && (len(log.rows) != 1 || log.rows[0].State != "finished" || log.rows[0].Count == 0) {
					t.Fatal("no subagent did anything", log.summary())
				}
				return heard.last
			}
			words := func() (found []string) {
				for name, text := range contents(t, dir) {
					if strings.Contains(name+text, "kestrel") {
						found = append(found, name)
					}
				}
				slices.Sort(found)
				return found
			}
			left := func(sessions ...string) (names []string) {
				t.Helper()
				for _, r := range AllRecords(base) {
					found, err := r.Except(t.Context(), sessions)
					if names = append(names, found...); err != nil {
						t.Fatal(err)
					}
				}
				return names
			}
			var first, second string
			say(&first, "kestrel", "begins", func() {})
			if !slices.Contains(left(), first) || len(left(first)) != 0 {
				t.Error("this version names its conversations in another way", left(), left(first))
			}
			if found := words(); len(found) < 2 {
				t.Fatal("nothing to delete", found)
			}
			forgotten := make(chan error, 1)
			say(&second, "heron", "begins", func() {
				go func() {
					_, err := forget(t.Context(), id, base, first)
					forgotten <- err
				}()
				time.Sleep(time.Second)
			})
			if err := <-forgotten; err != nil {
				t.Fatal(err)
			}
			if found := words(); len(found) != 0 || first == second {
				t.Error("this version keeps text somewhere else", found)
			}
			if heard := say(&second, "heron", "goes on", func() {}); !strings.Contains(heard, "MAIN heron begins") || !strings.Contains(heard, "heron answer") {
				t.Error("the other conversation has lost its past", len(heard))
			}
			if found := words(); len(found) != 0 {
				t.Error("the text came back", found)
			}
			if !slices.Contains(left(), second) || len(left(second)) != 0 {
				t.Error("something is left over", left(), left(second))
			}
		})
	}
}

// These two are told to record nothing of a ticket draft. GateRook deletes what the others record.
func TestSignedAppsRecordNoDraft(t *testing.T) {
	for id, ask := range map[string]func(t *testing.T, req Request, emit func(Event)) error{
		"codex": func(t *testing.T, req Request, emit func(Event)) error {
			return signedCodexTurn(t.Context(), t, req, emit, func(string) fields { return codexText("kestrel answer") })
		},
		claudeID: func(t *testing.T, req Request, emit func(Event)) error {
			_, turn := signedClaudeTurn(t, req.Profile, req, emit, func(w http.ResponseWriter, r *http.Request) {
				claudeModelStub(w, r, fields{"parts": []fields{{"type": "text", "text": "kestrel answer"}}})
			})
			return ends(t, turn)
		},
	} {
		t.Run(id, func(t *testing.T) {
			t.Parallel()
			base := filepath.Join(temp(t), "codex")
			var log report
			req := log.request(nil)
			req.Profile, req.Prompt, req.Once = privateProfile(id, base), "MAIN kestrel", true
			if err := os.MkdirAll(req.Profile, 0700); err != nil {
				t.Fatal(err)
			}
			if id == "codex" {
				write(t, base+"/auth.json", madeUpKey)
			}
			if err := ask(t, req, log.emit); err != nil || !strings.Contains(strings.Join(log.main, ""), "kestrel answer") {
				t.Fatal(err, log.main)
			}
			for name, text := range contents(t, req.Profile) {
				if strings.Contains(name+text, "kestrel") {
					t.Error("this version records a draft in", name)
				}
			}
			for _, r := range AllRecords(base) {
				if names, err := r.Except(t.Context(), nil); err != nil || len(names) != 0 {
					t.Error("this version records the session of a draft", names, err)
				}
			}
		})
	}
}

// Codex starts only in a folder with a sign-in. Nothing here uses this one.
const madeUpKey = `{"auth_mode":"apikey","OPENAI_API_KEY":"made-up"}`

func TestSignedCodexDeletesItsThread(t *testing.T) {
	dir := temp(t)
	write(t, dir+"/auth.json", madeUpKey)
	var log report
	req := log.request(nil)
	req.Profile = dir
	thread := ""
	if err := signedCodexTurn(t.Context(), t, req, func(e Event) {
		if e.Kind == "session" {
			thread = strings.TrimPrefix(e.Session, "key")
		}
	}, func(string) fields { return codexText("Done.") }); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	f, list := appFolder{id: "codex", dir: dir, root: root}, []string{thread}
	files := "sessions/*/*/*/*-" + thread + ".*"
	if len(f.files(files)) != 1 {
		t.Fatal("nothing to delete")
	}
	if err := f.askCodex(t.Context(), list); err != nil || len(f.files(files)) != 0 {
		t.Fatal(err, f.files(files))
	}
}
