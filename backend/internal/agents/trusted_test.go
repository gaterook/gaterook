package agents

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// trustedStand is a run without folders whose developer trusts one.
type trustedStand struct {
	*testing.T
	req     Request
	dir     string
	trusted []TrustedFolder
	steps   []Step
	checks  int
}

func newTrustedStand(t *testing.T) *trustedStand {
	t.Helper()
	s := &trustedStand{T: t, dir: temp(t)}
	s.put("src/pay.ts", "const retries = 1;\n")
	s.trusted = []TrustedFolder{{ID: "orders-id", Name: "work/orders", Place: func(context.Context) (string, error) {
		s.checks++
		return s.dir, nil
	}}}
	s.req = Request{Profile: temp(t), opened: new(openedFolders), did: func(step Step) { s.steps = append(s.steps, step) },
		Trusted: func() []TrustedFolder { return slices.Clone(s.trusted) }}
	t.Cleanup(s.req.opened.close)
	return s
}
func (s *trustedStand) put(name, text string) {
	s.Helper()
	file := filepath.Join(s.dir, name)
	if err := errors.Join(os.MkdirAll(filepath.Dir(file), 0700), os.WriteFile(file, []byte(text), 0600)); err != nil {
		s.Fatal(err)
	}
}
func (s *trustedStand) call(args fields) (string, error) {
	s.Helper()
	raw, err := json.Marshal(args)
	if err != nil {
		s.Fatal(err)
	}
	result, err := invokeTool(s.Context(), s.req, nil, TrustedTool, raw)
	return result.Text, err
}
func (s *trustedStand) revision(name string) string {
	s.Helper()
	text, err := s.call(fields{"action": "read", "folder": "orders-id", "path": name})
	var v struct{ Revision string }
	if err != nil || json.Unmarshal([]byte(text), &v) != nil || v.Revision == "" {
		s.Fatal(text, err)
	}
	return v.Revision
}
func (s *trustedStand) content(name string) string {
	s.Helper()
	data, err := os.ReadFile(filepath.Join(s.dir, name))
	if err != nil {
		s.Fatal(err)
	}
	return string(data)
}

func TestTrustedFoldersAreReadAtOnceAndChangedAfterADecision(t *testing.T) {
	s := newTrustedStand(t)
	if text, err := s.call(fields{"action": "folders"}); err != nil || text != `[{"folder":"orders-id","name":"work/orders"}]` || strings.Contains(text, s.dir) {
		t.Fatal(text, err)
	}
	if text, err := s.call(fields{"action": "list", "folder": "orders-id", "path": "."}); err != nil || text != `["src/"]` {
		t.Fatal(text, err)
	}
	revision := s.revision("src/pay.ts")
	change := fields{"action": "write", "folder": "orders-id", "path": "src/pay.ts", "text": "const retries = 3;\n", "revision": revision}
	if _, err := s.call(change); err == nil || s.content("src/pay.ts") != "const retries = 1;\n" {
		t.Fatal("changed a file without anybody to ask", err)
	}
	var asked []Edit
	answer := false
	s.req.Confirm = func(_ context.Context, e Edit) bool { asked = append(asked, e); return answer }
	if _, err := s.call(change); err == nil || s.content("src/pay.ts") != "const retries = 1;\n" {
		t.Fatal("changed a file against the answer", err)
	}
	answer = true
	if _, err := s.call(change); err != nil || s.content("src/pay.ts") != "const retries = 3;\n" {
		t.Fatal(err)
	}
	want := Edit{Title: "work/orders / src/pay.ts", Before: "const retries = 1;\n", After: "const retries = 3;\n", Outside: true}
	if !slices.Equal(asked, []Edit{want, want}) {
		t.Fatal(asked)
	}
	// The revision is from before the change.
	if _, err := s.call(change); err == nil || len(asked) != 2 {
		t.Fatal("repeated a change", err)
	}
	steps := []Step{{"listed", "work/orders", -1}, {"read", "work/orders/src/pay.ts", -1}, {"changed", "work/orders/src/pay.ts", -1}}
	if !slices.Equal(s.steps, steps) {
		t.Fatal(s.steps)
	}
	if s.checks != 1 {
		t.Fatal("checked the repository for every file", s.checks)
	}
}

func TestTrustedCallsStayInsideTheFolder(t *testing.T) {
	s := newTrustedStand(t)
	s.put(".env", "TOKEN=secret")
	s.put(".git/config", "[remote]")
	// A checkout of GateRook has the data of its development build inside, also
	// the profile of the AI app.
	s.put("build/data/notes.md", "private")
	s.put("build/data/profiles/codex/notes.md", "private")
	s.put("build/main.go", "package main")
	data := filepath.Join(s.dir, "build", "data")
	s.req.Private, s.req.Profile = []string{filepath.Join(s.dir, "missing"), data}, filepath.Join(data, "profiles", "codex")
	outside := temp(t)
	if err := errors.Join(os.WriteFile(filepath.Join(outside, "notes.md"), []byte("private"), 0600), os.Symlink(outside, filepath.Join(s.dir, "link"))); err != nil {
		t.Fatal(err)
	}
	s.req.Confirm = allowed
	for _, args := range []fields{
		{"action": "read", "folder": "orders-id", "path": ".env"},
		{"action": "read", "folder": "orders-id", "path": ".git/config"},
		{"action": "read", "folder": "orders-id", "path": "link/notes.md"},
		{"action": "read", "folder": "orders-id", "path": "../notes.md"},
		{"action": "read", "folder": "orders-id", "path": filepath.Join(outside, "notes.md")},
		{"action": "list", "folder": "orders-id", "path": "build/data"},
		{"action": "list", "folder": "orders-id", "path": "build/data/profiles"},
		{"action": "read", "folder": "orders-id", "path": "build/data/notes.md"},
		// The disk may ignore the case of names.
		{"action": "read", "folder": "orders-id", "path": "build/DATA/notes.md"},
		{"action": "read", "folder": "orders-id", "path": "build/data/profiles/codex/notes.md"},
		{"action": "write", "folder": "orders-id", "path": "build/data/new.md", "text": "x", "revision": "new"},
		{"action": "write", "folder": "orders-id", "path": "link/new.md", "text": "x", "revision": "new"},
		{"action": "write", "folder": "orders-id", "path": ".git/hooks/pre-commit", "text": "x", "revision": "new"},
		{"action": "read", "folder": "web-id", "path": "src/pay.ts"},
		{"action": "read", "folder": "work/orders", "path": "src/pay.ts"},
		{"action": "read", "folder": s.dir, "path": "src/pay.ts"},
		{"action": "read", "path": "src/pay.ts"},
		{"action": "read", "folder": "orders-id", "path": "src/pay.ts", "text": "x"},
		{"action": "read", "folder": "orders-id", "path": "src/pay.ts", "root": 0},
		{"action": "command", "folder": "orders-id", "path": "."},
		{"action": "folders", "folder": "orders-id"},
		{"folder": "orders-id", "path": "src/pay.ts"},
	} {
		if text, err := s.call(args); err == nil || strings.Contains(text, "private") || strings.Contains(text, "secret") {
			t.Fatal("reached", args, text)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "new.md")); !os.IsNotExist(err) || len(s.steps) != 0 {
		t.Fatal("left the folder", err, s.steps)
	}
	if _, err := os.Stat(filepath.Join(data, "new.md")); !os.IsNotExist(err) {
		t.Fatal("wrote into private data", err)
	}
	for path, want := range map[string]string{".": `["build/","src/"]`, "build": `["main.go"]`} {
		if text, err := s.call(fields{"action": "list", "folder": "orders-id", "path": path}); err != nil || text != want {
			t.Fatal(text, err)
		}
	}
}

func TestEndedTrustStopsWhatIsInProgress(t *testing.T) {
	s := newTrustedStand(t)
	revision := s.revision("src/pay.ts")
	trusted := s.trusted
	change := fields{"action": "write", "folder": "orders-id", "path": "src/pay.ts", "text": "changed", "revision": revision}
	s.req.Confirm = func(context.Context, Edit) bool { s.trusted = nil; return true }
	if _, err := s.call(change); err == nil || s.content("src/pay.ts") == "changed" {
		t.Fatal("changed a folder that is no longer trusted", err)
	}
	if text, err := s.call(fields{"action": "folders"}); err != nil || text != "[]" {
		t.Fatal(text, err)
	}
	if text, err := s.call(fields{"action": "read", "folder": "orders-id", "path": "src/pay.ts"}); !errors.Is(err, trustEnded) || strings.Contains(text, "retries") {
		t.Fatal(text, err)
	}

	// The same while a text is read, and after the account changed.
	s.trusted = trusted
	looked := 0
	s.req.Trusted = func() []TrustedFolder {
		if looked++; looked > 1 {
			return nil
		}
		return trusted
	}
	if text, err := s.call(fields{"action": "read", "folder": "orders-id", "path": "src/pay.ts"}); !errors.Is(err, trustEnded) || strings.Contains(text, "retries") {
		t.Fatal(text, err)
	}
	s.req.Trusted = func() []TrustedFolder { return trusted }
	s.req.Confirm = allowed
	s.req.current = func() bool { return false }
	if _, err := s.call(change); err == nil || s.content("src/pay.ts") == "changed" {
		t.Fatal("wrote for another account", err)
	}
	if _, err := s.call(fields{"action": "read", "folder": "orders-id", "path": "src/pay.ts"}); err == nil {
		t.Fatal("read for another account")
	}
}

func TestAnotherFolderInTheSamePlaceIsNotTrusted(t *testing.T) {
	s := newTrustedStand(t)
	s.revision("src/pay.ts")
	moved := s.dir + "-moved"
	if err := os.Rename(s.dir, moved); err != nil {
		t.Fatal(err)
	}
	s.put("src/pay.ts", "const other = true;\n")
	// This turn goes on in the folder that it opened.
	if text, err := s.call(fields{"action": "read", "folder": "orders-id", "path": "src/pay.ts"}); err != nil || strings.Contains(text, "other") {
		t.Fatal(text, err)
	}
	// The next one checks the place again.
	s.req.opened.close()
	s.trusted[0].Place = func(context.Context) (string, error) { return "", errors.New("STALE") }
	if _, err := s.call(fields{"action": "read", "folder": "orders-id", "path": "src/pay.ts"}); !errors.Is(err, trustEnded) {
		t.Fatal(err)
	}
	// Nothing that holds the profile of the AI app is opened, whoever trusts it.
	// Only a part of the folder can stay closed.
	home := filepath.Dir(s.req.Profile)
	s.trusted[0].Place = func(context.Context) (string, error) { return home, nil }
	for _, private := range [][]string{nil, {home}, {filepath.Dir(home)}, {filepath.Join(home, "other")}} {
		s.req.Private = private
		if _, err := s.call(fields{"action": "list", "folder": "orders-id", "path": "."}); !errors.Is(err, trustEnded) {
			t.Fatal(private, err)
		}
	}
}

func TestTrustedFoldersAreOfferedToEveryRun(t *testing.T) {
	has := func(req Request, folders int) bool {
		return slices.ContainsFunc(req.offered(folders), func(f fields) bool { return f["name"] == TrustedTool })
	}
	req := Request{Trusted: func() []TrustedFolder { return nil }}
	if !has(req, 0) || !has(req, 2) || has(Request{}, 1) || has(Request{Trusted: req.Trusted, Once: true}, 0) {
		t.Fatal("wrong offer")
	}
	if err := Run(t.Context(), Request{Agent: "codex", Binding: "account", Prompt: "Hi", Once: true, Trusted: req.Trusted}, func(Event) {}); !errors.Is(err, invalid) {
		t.Fatal("one answer with folders", err)
	}
	if _, err := invokeTool(t.Context(), Request{}, nil, TrustedTool, json.RawMessage(`{"action":"folders"}`)); err == nil {
		t.Fatal("answered without the developer")
	}
}

// Other AI apps than Codex reach the folders over the bridge of their turn.
func TestTrustedFoldersThroughTheBridge(t *testing.T) {
	s := newTrustedStand(t)
	live := true
	s.req.Agent, s.req.current = "claude-desktop", func() bool { return live }
	s.req.team = newTeam(func(Event) {})
	s.req.Confirm = func(_ context.Context, e Edit) bool { return e.Outside }
	revision := s.revision("src/pay.ts")
	b, _, err := openBridge(t.Context(), s.req, nil)
	if err != nil {
		t.Fatal(err)
	}
	next := 0
	call := func(method, params string) (int, string) {
		next++
		w := httptest.NewRecorder()
		b.ServeHTTP(w, httptest.NewRequest("POST", b.endpoint(), strings.NewReader(`{"jsonrpc":"2.0","method":"`+method+`","params":`+params+`,"id":`+string(rune('0'+next))+`}`)))
		return w.Code, w.Body.String()
	}
	call("initialize", `{"protocolVersion":"2025-06-18"}`)
	if _, list := call("tools/list", `{}`); !strings.Contains(list, TrustedTool) || strings.Contains(list, "workspace_read") {
		t.Fatal(list)
	}
	if _, v := call("tools/call", `{"name":"workspace_trusted","arguments":{"action":"read","folder":"orders-id","path":"src/pay.ts"}}`); !strings.Contains(v, "const retries = 1;") {
		t.Fatal(v)
	}
	if _, v := call("tools/call", `{"name":"workspace_trusted","arguments":{"action":"write","folder":"orders-id","path":"src/pay.ts","text":"retries = 5","revision":"`+revision+`"}}`); !strings.Contains(v, "Saved.") || s.content("src/pay.ts") != "retries = 5" {
		t.Fatal(v)
	}
	s.trusted = nil
	if _, v := call("tools/call", `{"name":"workspace_trusted","arguments":{"action":"read","folder":"orders-id","path":"src/pay.ts"}}`); !strings.Contains(v, `"isError":true`) || strings.Contains(v, "retries") {
		t.Fatal(v)
	}
}
