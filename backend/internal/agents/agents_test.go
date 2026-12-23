package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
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
	if e := p.call("thread/start", fields{"cwd": p.cmd.Dir, "sandbox": "read-only", "approvalPolicy": "untrusted", "dynamicTools": tools(1, true, true, true, true, true)}, &thread); e != nil || !uuid.MatchString(thread.Thread.ID) {
		t.Error("thread", e)
	}
	var once struct {
		Thread struct {
			ID        string
			Ephemeral bool
		}
	}
	if e := p.call("thread/start", fields{"cwd": p.cmd.Dir, "sandbox": "read-only", "approvalPolicy": "untrusted", "ephemeral": true}, &once); e != nil || !uuid.MatchString(once.Thread.ID) || !once.Thread.Ephemeral {
		t.Error("single answer", e)
	}
	if e := checkProfile(dir); e != nil {
		t.Error(e)
	}
}
func allowed(context.Context, Edit) bool { return true }

func TestFilesRequireApprovalAndStableRevision(t *testing.T) {
	root := temp(t)
	other := temp(t)
	req := Request{Profile: temp(t), Directories: []string{root}}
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
		if _, err := dirs.invoke(ctx, Request{Confirm: allowed}, "workspace_write", a); err == nil {
			t.Fatal(name)
		}
	}
	write := json.RawMessage(`{"root":0,"path":"hello","text":"hello","revision":"new"}`)
	if _, e := dirs.invoke(ctx, req, "workspace_write", write); e == nil {
		t.Fatal("wrote without a decision")
	}
	req.Confirm = func(_ context.Context, e Edit) bool { return e.Before == "" && e.After == "hello" }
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
	w, lines := newWire(t)
	go w.says(
		`{"method":"item/agentMessage/delta","params":{"threadId":"other","turnId":"b","itemId":"1","delta":"omit"}}`,
		`{"method":"item/agentMessage/delta","params":{"threadId":"a","turnId":"b","itemId":"1","delta":"hi"}}`,
		`{"method":"item/completed","params":{"threadId":"a","turnId":"b","item":{"type":"agentMessage","id":"1","text":"hi!"}}}`,
		`{"method":"item/completed","params":{"threadId":"a","turnId":"b","item":{"type":"agentMessage","id":"1","text":"hi!"}}}`,
		`{"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":19,"windowDurationMins":300},"secondary":null}}}`,
		`{"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex_other","primary":{"usedPercent":90,"windowDurationMins":300}}}}`,
		`{"method":"account/rateLimits/updated","params":{"rateLimits":"later"}}`,
		`{"method":"thread/tokenUsage/updated","params":{"threadId":"a","turnId":"b","tokenUsage":{"total":{"totalTokens":32,"inputTokens":30,"outputTokens":2,"cachedInputTokens":12,"cacheWriteInputTokens":0},"last":{"totalTokens":20},"modelContextWindow":100}}}`,
		`{"method":"turn/plan/updated","params":{"threadId":"other","turnId":"b","plan":[{"step":"omit","status":"pending"}]}}`,
		`{"method":"turn/plan/updated","params":{"threadId":"a","turnId":"b","explanation":null,"plan":[{"step":"Read","status":"completed"},{"step":"Change","status":"inProgress"},{"step":" ","status":"pending"},{"step":"Test","status":"unknown"}]}}`,
		`{"method":"item/tool/requestUserInput","id":1,"params":{"threadId":"a","turnId":"b","questions":[{"id":"foo","question":"Choose","options":[{"label":"Yes","description":"Use the new parser."},{"label":"No"}]}]}}`,
	)
	s := session{in: w, out: lines}
	msg := ""
	var tokens, used, window int64
	var plan []PlanStep
	var limits []int
	turn := make(chan error, 1)
	req := Request{Ask: func(_ context.Context, qs []Question) (map[string]string, error) {
		if len(qs) != 1 || qs[0].Title != "Choose" || !slices.Equal(qs[0].Options, []string{"Yes", "No"}) || !slices.Equal(qs[0].Details, []string{"Use the new parser.", ""}) {
			t.Errorf("question %v", qs)
		}
		return map[string]string{"foo": "Yes"}, nil
	}}
	go func() {
		turn <- s.stream(t.Context(), req, nil, "a", "b", func(ev Event) {
			msg += ev.Text
			if ev.Kind == "limits" {
				limits = append(limits, left(ev.Limits.FiveHour), left(ev.Limits.Weekly))
			}
			if ev.Kind == "usage" && (ev.Turn || ev.Cost != nil || ev.Helped != (Tokens{}) || ev.CachedTokens != 12 || ev.CacheWrites == nil || *ev.CacheWrites != 0) {
				t.Error("a report covers the conversation, and a measured zero is a report", ev)
			}
			tokens += ev.TotalTokens
			used += ev.ContextUsed
			window += ev.ContextWindow
			plan = append(plan, ev.Plan...)
		})
	}()
	w.hears(`"answers":["Yes"]`)
	w.says(`{"method":"turn/completed","params":{"threadId":"a","turn":{"id":"b","status":"completed"}}}`)
	if err := ends(t, turn); err != nil || msg != "hi!" || tokens != 32 || used != 20 || window != 100 {
		t.Fatal(msg, tokens, used, window, err)
	}
	if !slices.Equal(plan, []PlanStep{{"Read", "done"}, {"Change", "current"}, {"Test", "pending"}}) {
		t.Fatal(plan)
	}
	if !slices.Equal(limits, []int{81, -1}) {
		t.Fatal(limits)
	}
}

// said joins the pieces of each message as a conversation does.
func said(events []Event) (messages []string) {
	for _, ev := range events {
		if last := len(messages) - 1; ev.Kind == "delta" && last >= 0 {
			messages[last] += ev.Text
		} else if ev.Text != "" {
			messages = append(messages, ev.Text)
		}
	}
	return messages
}

func TestStreamSeparatesMessages(t *testing.T) {
	delta := func(id, text string) string {
		return `{"method":"item/agentMessage/delta","params":{"threadId":"a","turnId":"b","itemId":"` + id + `","delta":"` + text + `"}}`
	}
	whole := func(id, text string) string {
		return `{"method":"item/completed","params":{"threadId":"a","turnId":"b","item":{"type":"agentMessage","id":"` + id + `","text":"` + text + `"}}}`
	}
	w, lines := newWire(t)
	go w.says(
		delta("1", "I check "), delta("1", "the branch."), whole("1", "I check the branch."),
		delta("2", "Then"), delta("2", " the tests"), whole("2", "Then the tests."),
		// Its text comes at once, after an empty piece.
		delta("3", ""), whole("3", "Both are fine."),
		whole("4", "Done."),
		`{"method":"turn/completed","params":{"threadId":"a","turn":{"id":"b","status":"completed"}}}`,
	)
	var events []Event
	s := session{in: w, out: lines}
	if err := s.stream(t.Context(), Request{}, nil, "a", "b", func(ev Event) { events = append(events, ev) }); err != nil {
		t.Fatal(err)
	}
	if got := said(events); !slices.Equal(got, []string{"I check the branch.", "Then the tests.", "Both are fine.", "Done."}) {
		t.Fatalf("%q", got)
	}
}

func TestDeniedCapabilities(t *testing.T) {
	for _, h := range []string{"127.0.0.1:443", "chatgpt.com:80", "chatgpt.com.evil:443", "auth.openai.com@evil:443"} {
		if permittedHost(h) {
			t.Fatal(h)
		}
	}
	if err := Run(t.Context(), Request{Agent: "codex", Prompt: "hello", Effort: "bypass"}, func(Event) {}); !errors.Is(err, invalid) {
		t.Fatal(err)
	}
	if err := Run(t.Context(), Request{Agent: "claude-desktop"}, func(Event) {}); !errors.Is(err, unavailable) {
		t.Fatal("other runner used")
	}
}

func TestRevisionAfterConsent(t *testing.T) {
	root := temp(t)
	req := Request{Profile: temp(t), Directories: []string{root}}
	dirs, e := openRoots(req)
	if e != nil {
		t.Fatal(e)
	}
	defer dirs.close()
	file := filepath.Join(root, "draft")
	req.Confirm = func(context.Context, Edit) bool {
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
		if ParseBrowserAction(name, []byte(raw)).Action != "" {
			t.Fatal("invalid method", raw)
		}
	}
	if ParseBrowserAction(name, data).Action != "links" || ParseBrowserAction("workspace_app_window", []byte(`{"action":"press_button","button":"Save"}`)).Action != "press_button" {
		t.Fatal("valid personal actions rejected")
	}
	for _, enabled := range []bool{true, false} {
		b, _ := json.Marshal(tools(0, enabled, false, true, false, false))
		if strings.Contains(string(b), name) != enabled || strings.Contains(string(b), "workspace_read") {
			t.Fatal("invalid capability declaration")
		}
	}
	out := new(output)
	s := session{in: out}
	called, current := 0, true
	req := Request{
		Agent:   "codex",
		current: func() bool { return current },
		Browser: func(ctx context.Context, tool string, args []byte) (BrowserResult, error) {
			called++
			current = false
			return BrowserResult{Text: "private labels"}, nil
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
	req := Request{Profile: temp(t), Directories: []string{temp(t), temp(t)}}
	dirs, e := openRoots(req)
	if e != nil {
		t.Fatal(e)
	}
	defer dirs.close()
	current := true
	req.current = func() bool { return current }
	req.Confirm = func(_ context.Context, e Edit) bool {
		if !strings.Contains(e.Title, "root 1") {
			t.Fatal("ambiguous approval", e.Title)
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

func TestAppWindowImagesStayOnVerifiedCodexChannel(t *testing.T) {
	const tool = "workspace_app_window"
	for _, action := range []string{"request_access", "screenshot"} {
		if ParseBrowserAction(tool, []byte(`{"action":"`+action+`"}`)).Action != action {
			t.Fatal("missing app action")
		}
		for _, name := range []string{"button", "pid", "window", "app", "ref"} {
			if ParseBrowserAction(tool, []byte(`{"action":"`+action+`","`+name+`":"x"}`)).Action != "" {
				t.Fatal("caller chose an unauthorized target")
			}
		}
	}
	const encoded = "private-image"
	current := true
	calls := 0
	req := Request{
		Agent: "codex", current: func() bool { return current },
		Browser: func(context.Context, string, []byte) (BrowserResult, error) {
			calls++
			return BrowserResult{JPEG: encoded}, nil
		},
	}
	out := new(output)
	s := session{in: out}
	frame := frame{ID: json.RawMessage("1"), Method: "item/tool/call"}
	n := notification{Tool: tool, Arguments: json.RawMessage(`{"action":"screenshot"}`)}
	if e := s.answer(t.Context(), req, nil, frame, n); e != nil {
		t.Fatal(e)
	}
	var response struct {
		Result struct {
			Success      bool
			ContentItems []map[string]string
		}
	}
	if json.Unmarshal(out.Bytes(), &response) != nil || !response.Result.Success || len(response.Result.ContentItems) != 1 {
		t.Fatal("missing image response")
	}
	item := response.Result.ContentItems[0]
	if len(item) != 2 || item["type"] != "inputImage" || item["imageUrl"] != "data:image/jpeg;base64,"+encoded {
		t.Fatal("invalid Codex content item")
	}
	if _, err := invokeTool(t.Context(), req, nil, tool, n.Arguments); err == nil || calls != 1 {
		t.Fatal("generic MCP invocation reached the image channel")
	}
	for _, what := range []string{"otherAgent", "wrongAction", "changedAccount"} {
		out.Reset()
		priv := req
		msg := n
		switch what {
		case "otherAgent":
			priv.Agent = "cursor"
		case "wrongAction":
			msg.Arguments = json.RawMessage(`{"action":"list_buttons"}`)
		case "changedAccount":
			priv.Browser = func(context.Context, string, []byte) (BrowserResult, error) {
				current = false
				return BrowserResult{JPEG: encoded}, nil
			}
		}
		e := s.answer(t.Context(), priv, nil, frame, msg)
		if what == "changedAccount" {
			if !errors.Is(e, accountChanged) || out.Len() != 0 {
				t.Fatal("sent a response after account change")
			}
		} else if e != nil || !strings.Contains(out.String(), `"success":false`) || strings.Contains(out.String(), encoded) {
			t.Fatal("image leaked", what)
		}
	}
}

func TestWindowInputArguments(t *testing.T) {
	const tool = "workspace_app_window"
	for _, raw := range []string{
		`{"action":"type_text","text":"\ud83c\udf0d test "}`,
		`{"action":"type_text","text":"` + strings.Repeat("é", 256) + `"}`,
		`{"action":"scroll","x":999,"y":0,"delta":-10}`,
		`{"action":"scroll","x":999,"y":0,"delta":10}`,
		`{"action":"drag","x":0,"y":0,"endX":0,"endY":1}`,
	} {
		if !ParseBrowserAction(tool, []byte(raw)).Input() || ParseBrowserAction("workspace_user_tab", []byte(raw)).Action != "" {
			t.Fatal("incorrect scope for valid window input")
		}
	}
	for _, raw := range []string{
		`{"action":"type_text","text":""}`, `{"action":"type_text","text":null}`,
		`{"action":"type_text","text":"x","submit":true}`, `{"action":"type_text","text":"x","button":""}`,
		`{"action":"type_text","text":"x","text":"other"}`, `{"action":"type_text","Text":"x"}`,
		`{"action":"type_text","text":"` + strings.Repeat("é", 256) + `x"}`,
		`{"action":"type_text","text":"\ud800"}`, `{"action":"type_text","text":"\udc00"}`,
		`{"action":"type_text","text":"` + string([]byte{0xff}) + `"}`,
		`{"action":"type_text","text":"x\n"}`, `{"action":"type_text","text":"x\u202e"}`,
		`{"action":"type_text","text":"x\u2028"}`, `{"action":"type_text","text":"x\u2029"}`,
		`{"action":"click","x":0}`, `{"action":"click","x":null,"y":0}`, `{"action":"click","x":"0","y":0}`,
		`{"action":"click","x":0.1,"y":0}`, `{"action":"click","x":0,"y":1e2}`,
		`{"action":"double_click","x":0,"y":1000}`, `{"action":"mouse_move","x":-1,"y":0}`,
		`{"action":"mouse_move","x":0,"y":0,"text":null}`, `{"action":"scroll","x":1,"y":1}`,
		`{"action":"scroll","x":1,"y":1,"delta":-11}`, `{"action":"scroll","x":1,"y":1,"delta":0}`,
		`{"action":"drag","x":0,"y":0,"endX":0,"endY":0}`, `{"action":"drag","x":0,"y":0,"endX":1}`,
		`{"action":"drag","x":0,"y":0,"endX":999,"endY":1000}`, `{"action":"click","x":0,"y":0,"input":true}`,
		`{"action":"focus","x":0,"y":1}`, `{"action":"screenshot","text":"x"}`,
	} {
		if ParseBrowserAction(tool, []byte(raw)).Action != "" {
			t.Fatal("accepted malformed window input", raw)
		}
	}
}

type echo struct{}

func (echo) Call(_ context.Context, name string, _ json.RawMessage) (string, error) {
	if name == "call_tool" {
		return "", errors.New("Needs approval in GRAI.")
	}
	return "private result", nil
}

func TestToolsReportFinishedWorkWithoutItsContents(t *testing.T) {
	dir := temp(t)
	if err := os.WriteFile(filepath.Join(dir, "app.ts"), []byte("private text"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	var done []Step
	req := Request{Services: echo{}, did: func(s Step) { done = append(done, s) }}
	call := func(tool, args string) {
		invokeTool(t.Context(), req, roots{root}, tool, json.RawMessage(args))
	}
	call("workspace_list", `{"root":0,"path":"."}`)
	call("workspace_read", `{"root":0,"path":"app.ts"}`)
	call("call_read_tool", `{"connection":"orders-db","tool":"sql_query","arguments":{"sql":"select secret"}}`)
	want := []Step{{"listed", ".", 0}, {"read", "app.ts", 0}, {"used", "sql_query", 0}}
	if !slices.Equal(done, want) {
		t.Fatal(done)
	}
	// Refused, failed and unfinished calls are not work, and neither is looking things up.
	call("workspace_read", `{"root":0,"path":".env"}`)
	call("workspace_read", `{"root":4,"path":"app.ts"}`)
	call("workspace_write", `{"root":0,"path":"app.ts","text":"new","revision":"new"}`)
	call("call_tool", `{"connection":"orders-db","tool":"sql_execute","arguments":{}}`)
	call("call_read_tool", `{"connection":"orders-db","tool":"<b>spoofed</b> name","arguments":{}}`)
	call("list_connections", `{}`)
	if !slices.Equal(done, want) {
		t.Fatal(done)
	}
}
