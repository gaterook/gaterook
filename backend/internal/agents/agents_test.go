package agents

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func temp(t *testing.T) string {
	d, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	if err := os.Chmod(d, 0700); err != nil {
		t.Fatal(err)
	}
	return d
}
func TestSignedAppServer(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CODEX") != "1" {
		t.Skip("requires a signed local Codex installation")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	exe, e := verifiedCodex(ctx)
	if e != nil {
		t.Fatal(e)
	}
	dir := temp(t)
	p, e := start(ctx, exe, dir)
	if e != nil {
		t.Fatal(e)
	}
	defer p.close()
	if _, e := p.account(); !errors.Is(e, signInRequired) {
		t.Fatalf("isolated profile: %v", e)
	}
	var thread struct{ Thread struct{ ID string } }
	if e := p.call("thread/start", fields{"cwd": p.cmd.Dir, "sandbox": "read-only", "approvalPolicy": "untrusted", "dynamicTools": tools(1)}, &thread); e != nil || !uuid.MatchString(thread.Thread.ID) {
		t.Error("thread", e)
	}
	if e := checkProfile(dir); e != nil {
		t.Error(e)
	}
}
func TestFilesRequireApprovalAndStableRevision(t *testing.T) {
	root := temp(t)
	other := temp(t)
	req := Request{Profile: temp(t), Directories: []string{root}, Mode: "manual"}
	dirs, e := openRoots(req)
	if e != nil {
		t.Fatal(e)
	}
	defer dirs.close()
	ctx := t.Context()
	if err := os.Symlink(other, filepath.Join(root, "escape")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../private", "escape/new", ".git/hooks/post-commit", ".env", "x\\y", ".ssh/config", "./file"} {
		a, _ := json.Marshal(fields{"root": 0, "path": name, "text": "hello", "revision": "new"})
		if _, err := dirs.invoke(ctx, Request{Mode: "auto"}, "workspace_write", a); err == nil {
			t.Fatal(name)
		}
	}
	write := json.RawMessage(`{"root":0,"path":"hello","text":"hello","revision":"new"}`)
	if _, e := dirs.invoke(ctx, req, "workspace_write", write); e == nil {
		t.Fatal("manual approval skipped")
	}
	req.Confirm = func(_ context.Context, title, before, after string) bool { return before == "" && after == "hello" }
	if _, e := dirs.invoke(ctx, req, "workspace_write", write); e != nil {
		t.Fatal(e)
	}
	if _, e := dirs.invoke(ctx, req, "workspace_write", write); e == nil {
		t.Fatal("stale write")
	}
	s, e := dirs.invoke(ctx, req, "workspace_read", json.RawMessage(`{"root":0,"path":"hello"}`))
	if e != nil || !strings.Contains(s, "hello") {
		t.Fatal(s, e)
	}
}

type output struct{ bytes.Buffer }

func (o *output) Close() error { return nil }
func TestStream(t *testing.T) {
	data := strings.Join([]string{
		`{"method":"item/agentMessage/delta","params":{"threadId":"other","turnId":"b","itemId":"1","delta":"omit"}}`,
		`{"method":"item/agentMessage/delta","params":{"threadId":"a","turnId":"b","itemId":"1","delta":"hi"}}`,
		`{"method":"item/completed","params":{"threadId":"a","turnId":"b","item":{"type":"agentMessage","id":"1","text":"hi!"}}}`,
		`{"method":"item/completed","params":{"threadId":"a","turnId":"b","item":{"type":"agentMessage","id":"1","text":"hi!"}}}`,
		`{"method":"thread/tokenUsage/updated","params":{"threadId":"a","turnId":"b","tokenUsage":{"total":{"totalTokens":32}}}}`,
		`{"method":"item/tool/requestUserInput","id":1,"params":{"threadId":"a","turnId":"b","questions":[{"id":"foo","question":"Choose","options":[{"label":"Yes"}]}]}}`,
		`{"method":"turn/completed","params":{"threadId":"a","turn":{"id":"b","status":"completed"}}}`,
	}, "\n")
	out := new(output)
	s := session{in: out, out: bufio.NewScanner(strings.NewReader(data))}
	msg := ""
	var tokens int64
	err := s.stream(t.Context(), Request{Ask: func(_ context.Context, qs []Question) (map[string]string, error) {
		if len(qs) != 1 || qs[0].Title != "Choose" || qs[0].Options[0] != "Yes" {
			t.Fatalf("question %v", qs)
		}
		return map[string]string{"foo": "Yes"}, nil
	}}, nil, "a", "b", func(ev Event) { msg += ev.Text; tokens += ev.TotalTokens })
	if err != nil || msg != "hi!" || tokens != 32 || !strings.Contains(out.String(), `"answers":["Yes"]`) {
		t.Fatal(msg, tokens, out.String(), err)
	}
}
func TestDeniedCapabilities(t *testing.T) {
	for _, h := range []string{"127.0.0.1:443", "chatgpt.com:80", "chatgpt.com.evil:443", "auth.openai.com@evil:443"} {
		if permittedHost(h) {
			t.Fatal(h)
		}
	}
	if err := Run(t.Context(), Request{Agent: "codex", Prompt: "hello", Mode: "bypass"}, func(Event) {}); !errors.Is(err, invalid) {
		t.Fatal(err)
	}
	if err := Run(t.Context(), Request{Agent: "claude-desktop"}, func(Event) {}); !errors.Is(err, unavailable) {
		t.Fatal("other runner used")
	}
}

func TestRevisionAfterConsent(t *testing.T) {
	root := temp(t)
	req := Request{Profile: temp(t), Directories: []string{root}, Mode: "manual"}
	dirs, e := openRoots(req)
	if e != nil {
		t.Fatal(e)
	}
	defer dirs.close()
	file := filepath.Join(root, "draft")
	req.Confirm = func(ctx context.Context, title, before, after string) bool {
		if err := os.WriteFile(file, []byte("user change"), 0600); err != nil {
			t.Fatal(err)
		}
		return true
	}
	for _, raw := range []string{
		`{"root":0,"path":"draft","text":"edit","revision":"new"}`,
		`{"root":0,"path":"draft","path":"other","text":"edit","revision":"new"}`,
		`{"root":0,"path":"other","revision":"new"}`,
	} {
		if _, e := dirs.invoke(t.Context(), req, "workspace_write", json.RawMessage(raw)); e == nil {
			t.Fatal("stale or malformed approval accepted")
		}
	}
	b, e := os.ReadFile(file)
	if e != nil || string(b) != "user change" {
		t.Fatal("overwrote concurrent edit", e)
	}
}

func TestPersonalToolsAndAccountChange(t *testing.T) {
	const name = "workspace_user_tab"
	data := json.RawMessage(`{"action":"links"}`)
	for _, raw := range []string{
		`{"action":"links","ref":"l1"}`, `{"action":"links","action":"scroll_up"}`,
		`{"action":"open_link"}`, `{"action":"execute"}`, `{"action":"focus"}`,
		`{"action":"links","code":"x"}`,
	} {
		if validBrowser(name, []byte(raw)) {
			t.Fatal("invalid method", raw)
		}
	}
	if !validBrowser(name, data) || !validBrowser("workspace_app_window", []byte(`{"action":"press_button","button":"Save"}`)) {
		t.Fatal("valid personal actions rejected")
	}
	for _, enabled := range []bool{true, false} {
		b, _ := json.Marshal(tools(0, enabled))
		if strings.Contains(string(b), name) != enabled || strings.Contains(string(b), "workspace_read") {
			t.Fatal("invalid capability declaration")
		}
	}
	out := new(output)
	s := session{in: out}
	called, current := 0, true
	req := Request{
		current: func() bool { return current },
		Browser: func(ctx context.Context, tool string, args []byte) (string, error) {
			called++
			current = false
			return "private labels", nil
		},
	}
	msg := frame{ID: json.RawMessage("1"), Method: "item/tool/call"}
	n := notification{Tool: name, Arguments: data}
	for range 2 {
		if err := s.answer(t.Context(), req, nil, msg, n); !errors.Is(err, accountChanged) {
			t.Fatal(err)
		}
	}
	if out.Len() != 0 || called != 1 {
		t.Fatal("released result to another account or executed again", out.String(), called)
	}
}
func TestRevocationDuringManualFileApproval(t *testing.T) {
	req := Request{Profile: temp(t), Directories: []string{temp(t), temp(t)}, Mode: "manual"}
	dirs, e := openRoots(req)
	if e != nil {
		t.Fatal(e)
	}
	defer dirs.close()
	current := true
	req.current = func() bool { return current }
	req.Confirm = func(ctx context.Context, title, before, after string) bool {
		if !strings.Contains(title, "root 1") {
			t.Fatal("ambiguous approval", title)
		}
		current = false
		return true
	}
	if _, err := dirs.invoke(t.Context(), req, "workspace_write", json.RawMessage(`{"root":1,"path":"new","revision":"new","text":"edit"}`)); err == nil {
		t.Fatal("approval persisted across account change")
	}
	for _, root := range req.Directories {
		if _, err := os.Stat(filepath.Join(root, "new")); !os.IsNotExist(err) {
			t.Fatal("wrote to revoked root")
		}
	}
}
