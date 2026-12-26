package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// access is a run with a folder of its own and one that the developer trusts, both
// with a history, and what each AI app has to be able to do there.
type access struct {
	run, trusted string
	req          Request
	calls        []accessCall
	log          report
	asked        []string
}

type accessCall struct {
	tool string
	args fields
	want string
}

func newAccess(t *testing.T) *access {
	t.Helper()
	gittest.Full(t)
	// The program that a developer has comes first. This one reaches no network.
	hub, places := scripted(t, "echo https://github.com/acme/orders/pull/12\n"), programs.Places
	if err := os.Remove(filepath.Join(hub, "git")); err != nil {
		t.Fatal(err)
	}
	programs.Places = func() []string { return append(places(), systemPlaces()...) }
	git, err := programs.First(t.Context(), "git")
	if err != nil {
		t.Skip(err)
	}
	a := &access{run: temp(t), trusted: temp(t)}
	for dir, text := range map[string]string{a.run: "in the run", a.trusted: "in the trusted folder"} {
		if err := os.WriteFile(filepath.Join(dir, "pay.ts"), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"config", "user.name", "Octo"}, {"config", "user.email", "octo@example.org"}, {"config", "commit.gpgSign", "false"}, {"add", "."}, {"commit", "-qm", "Work " + text}} {
			cmd := git.Command(t.Context(), append([]string{"-C", dir}, args...)...)
			cmd.Env = append(cmd.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatal(args, string(out), err)
			}
		}
	}
	a.req = a.log.request(nil)
	a.req.Directories, a.req.Private, a.req.opened = []string{a.run}, []string{temp(t)}, new(openedFolders)
	t.Cleanup(a.req.opened.close)
	a.req.Commands = func() bool { return false }
	questions := make(chan struct{}, 1)
	a.req.Confirm = func(_ context.Context, e Edit) bool {
		questions <- struct{}{}
		defer func() { <-questions }()
		a.asked = append(a.asked, e.Command)
		return true
	}
	a.req.Trusted = func() []TrustedFolder {
		return []TrustedFolder{{ID: "orders-id", Name: "work/orders", Place: func(context.Context) (string, error) { return a.trusted, nil }}}
	}
	a.calls = []accessCall{
		{"workspace_list", fields{"root": 0, "path": "."}, "pay.ts"},
		{"workspace_read", fields{"root": 0, "path": "pay.ts"}, "in the run"},
		{"workspace_write", fields{"root": 0, "path": "new.ts", "text": "new here", "revision": "new"}, "Saved."},
		{TrustedTool, fields{"action": "folders"}, "work/orders"},
		{TrustedTool, fields{"action": "read", "folder": "orders-id", "path": "pay.ts"}, "in the trusted folder"},
		{TrustedTool, fields{"action": "write", "folder": "orders-id", "path": "new.ts", "text": "new there", "revision": "new"}, "Saved."},
		{CommandTool, fields{"root": 0, "command": "git log --format=%s"}, "Work in the run"},
		{CommandTool, fields{"folder": "orders-id", "command": "git log --format=%s"}, "Work in the trusted folder"},
		{CommandTool, fields{"root": 0, "command": "git commit --allow-empty -m 'Asked first'"}, "Asked first"},
		{CommandTool, fields{"folder": "orders-id", "command": "git commit --allow-empty -m 'Asked there'"}, "Asked there"},
		{CommandTool, fields{"root": 0, "command": "gh pr create --fill"}, "https://github.com/acme/orders/pull/12"},
	}
	return a
}

// systemPlaces is where the programs of this computer are, whatever a test replaced.
var systemPlaces = programs.Places

// happened checks what the calls left behind, and which of them waited for the developer.
func (a *access) happened(t *testing.T) {
	t.Helper()
	for path, want := range map[string]string{filepath.Join(a.run, "new.ts"): "new here", filepath.Join(a.trusted, "new.ts"): "new there"} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Error(path, string(got), err)
		}
	}
	slices.Sort(a.asked)
	if want := []string{"", "", "gh pr create --fill", "git commit --allow-empty -m 'Asked first'", "git commit --allow-empty -m 'Asked there'"}; !slices.Equal(a.asked, want) {
		t.Errorf("%q", a.asked)
	}
}

// Every AI app reaches the folders of the run, the trusted folders, git and gh. Codex
// calls the tools itself. The others call them through the bridge, after they asked for
// a permission by the name of the tool.
func TestEveryAppReachesFoldersAndGit(t *testing.T) {
	for _, app := range []string{"codex", claudeID, "cursor", "copilot", "antigravity"} {
		t.Run(app, func(t *testing.T) {
			a := newAccess(t)
			a.req.Agent, a.req.Profile = app, temp(t)
			files, err := openRoots(a.req)
			if err != nil {
				t.Fatal(err)
			}
			defer files.close()
			offered := a.req.offered(len(files))
			var b *turnBridge
			if app != "codex" {
				if b, _, err = openBridge(t.Context(), a.req, files); err != nil {
					t.Fatal(err)
				}
			}
			for i, call := range a.calls {
				raw, _ := json.Marshal(call.args)
				if !slices.ContainsFunc(offered, func(f fields) bool { return f["name"] == call.tool }) {
					t.Fatal("no", call.tool)
				}
				text, ok := "", false
				if app == "codex" {
					items, done := codexTool(t.Context(), a.req, files, call.tool, raw)
					text, ok = fmt.Sprint(items), done
				} else {
					permitted(t, a.req, app, call.tool, raw)
					if i == 0 {
						through(t, b, 0, "initialize", fields{"protocolVersion": "2025-06-18"})
						through(t, b, 1, "tools/list", fields{})
					}
					text = through(t, b, i+2, "tools/call", fields{"name": call.tool, "arguments": call.args})
					ok = !strings.Contains(text, `"isError":true`)
				}
				if !ok || !strings.Contains(text, call.want) {
					t.Error(call, text)
				}
			}
			a.happened(t)
		})
	}
}

func through(t *testing.T, b *turnBridge, id int, method string, params fields) string {
	t.Helper()
	raw, _ := json.Marshal(fields{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, httptest.NewRequest("POST", b.endpoint(), bytes.NewReader(raw)))
	return w.Body.String()
}

// permitted checks that GateRook answers the app's own question about a tool.
func permitted(t *testing.T, req Request, app, tool string, args json.RawMessage) {
	t.Helper()
	if app == claudeID {
		var input bytes.Buffer
		f := claudeFrame{RequestID: "request"}
		f.Request.Subtype, f.Request.ToolName, f.Request.Input = "can_use_tool", "mcp__gaterook__"+tool, args
		if err := (&claudeStream{input: claudeWrite{&input}}).permission(t.Context(), req, len(req.Directories), f); err != nil || !strings.Contains(input.String(), `"behavior":"allow"`) {
			t.Fatal(tool, input.String(), err)
		}
		return
	}
	s, _ := acpTranscript(app)
	s.id, s.req = "scope", req
	var calls []fields
	titles := []string{"gaterook-" + tool + ": " + tool, "gaterook/" + tool, "mcp__gaterook__" + tool, "Run mcp_gaterook_" + tool}
	if app == "copilot" {
		titles, s.req.team = []string{tool}, newTeam(func(Event) {})
		s.req.team.opens("id", "gaterook-"+tool, args)
	}
	for _, title := range titles {
		calls = append(calls, fields{"kind": "other", "toolCallId": "id", "title": title})
	}
	if app == "antigravity" {
		calls = append(calls, fields{"kind": "execute", "toolCallId": "id", "title": "MCP Tool " + tool, "name": "call_mcp_tool", "rawInput": fields{"ServerName": "gaterook", "ToolName": tool, "Arguments": args}})
	}
	for _, call := range calls {
		raw, _ := json.Marshal(fields{"sessionId": "scope", "toolCall": call, "options": []fields{{"optionId": "once", "kind": "allow_once"}}})
		if got, err := s.request(t.Context(), "session/request_permission", raw); err != nil || got["outcome"].(fields)["optionId"] != "once" {
			t.Fatal(call, got, err)
		}
	}
}

// The signed Codex carries out all of it in one script.
func TestSignedCodexReachesFoldersAndGit(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CODEX") != "1" {
		t.Skip("requires a signed local Codex installation")
	}
	a := newAccess(t)
	script := "const all = ["
	for _, call := range a.calls {
		args, _ := json.Marshal(call.args)
		script += fmt.Sprintf("\ntools.%s(%s),", call.tool, args)
	}
	var last string
	if err := signedCodexTurn(t.Context(), t, a.req, a.log.emit, func(input string) fields {
		if last = codexOutput(input, "work"); last == "" {
			return codexScript("work", script+"];\ntext((await Promise.all(all)).join(\"\\n\"))")
		}
		return codexText("Done.")
	}); err != nil {
		t.Fatal(err, a.log.main)
	}
	for _, call := range a.calls {
		if !strings.Contains(last, call.want) {
			t.Error(call, last)
		}
	}
	a.happened(t)
}

// The signed Claude Code calls all of the tools at once.
func TestSignedClaudeReachesFoldersAndGit(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	a := newAccess(t)
	var parts []fields
	for _, call := range a.calls {
		parts = append(parts, fields{"type": "tool_use", "name": "mcp__gaterook__" + call.tool, "input": call.args})
	}
	last := ""
	_, turn := signedClaudeTurn(t, temp(t), a.req, a.log.emit, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if bytes.Contains(body, []byte(`"tool_result"`)) {
			last = string(body)
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		claudeModelStub(w, r, fields{"parts": parts})
	})
	if err := ends(t, turn); err != nil {
		t.Fatal(err, a.log.main)
	}
	for _, call := range a.calls {
		if !strings.Contains(last, call.want) {
			t.Error(call, last)
		}
	}
	a.happened(t)
}
