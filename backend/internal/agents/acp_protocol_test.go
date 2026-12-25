package agents

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func acpTranscript(id string, frames ...string) (*acpSession, *output) {
	out := new(output)
	s := &acpSession{spec: providers[id], out: bufio.NewScanner(strings.NewReader(strings.Join(frames, "\n"))), in: out, cancel: func() {}, seen: map[string]bool{}, apart: map[string]bool{}, tasks: map[string]string{}}
	return s, out
}

func TestACPVersionAndCapabilities(t *testing.T) {
	for _, p := range providers {
		if p.versionOK("grok 2.0.13") || p.versionOK(p.version+"-modified") {
			t.Fatal("unexpected executable", p.id)
		}
		if p.supports(acpHello{ProtocolVersion: 1}) {
			t.Fatal("accepted missing MCP capability", p.id)
		}
	}
	var h acpHello
	if err := json.Unmarshal([]byte(`{"protocolVersion":1,"agentInfo":{"name":"Copilot","version":"1.0.129"},"authMethods":[{"id":"copilot-login"}],"agentCapabilities":{"mcpCapabilities":{"http":true}}}`), &h); err != nil {
		t.Fatal(err)
	}
	if !providers["copilot"].supports(h) || providers["cursor"].supports(h) || providers["antigravity"].supports(h) {
		t.Fatal("provider substitution")
	}
	h.AgentInfo.Version = "0.1"
	if providers["copilot"].supports(h) {
		t.Fatal("unverified version")
	}
	h.AgentInfo.Version = "1.0.129"
	h.AgentCapabilities.MCPCapabilities.HTTP = false
	if providers["copilot"].supports(h) {
		t.Fatal("session without scoped channel")
	}
	// These CLIs update themselves, so every later version counts too.
	for version, want := range map[string]bool{
		"1.5.25": true, "1.5.26": true, "1.6.4": true, "1.10.0": true, "2.0.0": true, "1.6.0-rc.1": true,
		"1.5.24": false, "1.4.99": false, "0.9.9": false, "1.5.25-rc.1": false, "1.6": false, "v1.6.4": false, "1.6.4 beta": false, "": false,
	} {
		p := providers["antigravity"]
		h.AgentInfo.Name, h.AgentInfo.Version = "Antigravity ACP Server", version
		h.AuthMethods, h.AgentCapabilities.MCPCapabilities.HTTP = []struct{ ID string }{{"oauth-personal"}}, true
		if p.versionOK(version+"\n") != want || p.supports(h) != want {
			t.Fatal("wrong answer about version", version)
		}
	}
	for out, want := range map[string]bool{
		"GitHub Copilot CLI 1.0.129.": true, "GitHub Copilot CLI 1.0.130.\nA new version is available.": true, "GitHub Copilot CLI 1.1.0": true,
		"GitHub Copilot CLI 1.0.128.": false, "GitHub Copilot CLI .": false, "1.0.130": false,
	} {
		if providers["copilot"].versionOK(out) != want {
			t.Fatal("wrong answer about version", out)
		}
	}
	// The scripts of Cursor have no signature, so only the package that was checked counts.
	if providers["cursor"].versionOK("2026.12.16-0000000") || providers["cursor"].versionOK("2027.1.1") {
		t.Fatal("a package that nobody checked")
	}
}

func TestACPResumeAndNoReplay(t *testing.T) {
	for _, id := range []string{"cursor", "antigravity", "copilot"} {
		s, out := acpTranscript(id,
			`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"previous","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"replay"}}}}`,
			`{"jsonrpc":"2.0","id":1,"result":{"models":{"currentModelId":"alpha","availableModels":[{"modelId":"alpha"},{"modelId":"beta"}]}}}`,
			`{"jsonrpc":"2.0","id":2,"result":{}}`,
			`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"previous","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"fresh"}}}}`,
			`{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}`)
		s.hello.AgentCapabilities.LoadSession = true
		s.hello.AgentCapabilities.SessionCapabilities.Resume = json.RawMessage("{}")
		s.req.Binding = id
		s.req.Model = "beta"
		text := ""
		s.emit = func(ev Event) { text += ev.Text }
		state, err := s.open(t.Context(), "/isolated", "http://127.0.0.1/example", "previous")
		if err != nil || s.id != "previous" {
			t.Fatal(id, err)
		}
		if err = s.configure(t.Context(), state); err != nil {
			t.Fatal(err)
		}
		var result struct{ StopReason string }
		if err = s.call(t.Context(), "session/prompt", fields{"sessionId": s.id}, &result); err != nil || text != "fresh" || result.StopReason != "end_turn" {
			t.Fatal(id, err, text)
		}
		expected := "session/load"
		if id == "antigravity" {
			expected = "session/resume"
		}
		if !strings.Contains(out.String(), expected) || strings.Contains(out.String(), "session/new") || !strings.Contains(out.String(), "session/set_model") {
			t.Fatal(out.String())
		}
	}
	s, out := acpTranscript("cursor")
	if _, err := s.open(t.Context(), "/isolated", "", "existing"); !errors.Is(err, unavailable) || out.Len() != 0 {
		t.Fatal("fresh turn replacing unsupported resume", err)
	}
	if err := s.update([]byte(`{"sessionId":"other","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"wrong recipient"}}}`)); !errors.Is(err, protocolError) {
		t.Fatal("another session accepted")
	}
}

// Without this request the model of Antigravity 1.6 sees only the names of the tools.
func TestAntigravityDescribesTheToolsToItsModel(t *testing.T) {
	open := func(id, endpoint, resume string) string {
		s, out := acpTranscript(id, `{"jsonrpc":"2.0","id":1,"result":{"sessionId":"previous"}}`)
		s.hello.AgentCapabilities.LoadSession = true
		s.hello.AgentCapabilities.SessionCapabilities.Resume = json.RawMessage("{}")
		if _, err := s.open(t.Context(), "/isolated", endpoint, resume); err != nil {
			t.Fatal(id, resume, err)
		}
		return out.String()
	}
	for id := range providers {
		for _, resume := range []string{"", "previous"} {
			sent := open(id, "http://127.0.0.1/example", resume)
			if strings.Contains(sent, `"_meta":{"antigravity":{"eagerMcpServers":["gaterook"]}}`) != (id == "antigravity") || strings.Contains(sent, "_meta") != (id == "antigravity") {
				t.Error(id, resume, sent)
			}
		}
	}
	if sent := open("antigravity", "", ""); strings.Contains(sent, "_meta") {
		t.Error("a session without tools", sent)
	}
}

func TestACPSeparatesMessages(t *testing.T) {
	named := func(id, text string) string {
		return strings.TrimSuffix(acpText(text), "}") + `,"messageId":"` + id + `"}`
	}
	const call = `{"sessionUpdate":"tool_call","toolCallId":"1","title":"Read","status":"pending"}`
	for id := range providers {
		s, _ := acpTranscript(id)
		s.id = "main"
		var events []Event
		s.emit = func(e Event) { events = append(events, e) }
		for _, update := range []string{
			acpText("I check "), acpText("the branch."), call, call, acpText("It is"), acpText(" clean."),
			named("a", "Now "), named("a", "the tests."), named("b", "Done."),
		} {
			if err := s.update([]byte(`{"sessionId":"main","update":` + update + `}`)); err != nil {
				t.Fatal(id, err)
			}
		}
		if got := said(events); !slices.Equal(got, []string{"I check the branch.", "It is clean.", "Now the tests.", "Done."}) {
			t.Fatalf("%s %q", id, got)
		}
	}
}

func TestACPPlanAndContext(t *testing.T) {
	s, _ := acpTranscript("cursor")
	s.id = "scope"
	var events []Event
	s.emit = func(e Event) { events = append(events, e) }
	for _, update := range []string{
		`{"sessionUpdate":"plan","entries":[{"content":"Read the worker","priority":"high","status":"completed"},{"content":"Add the test","status":"in_progress"},{"content":"","status":"pending"}]}`,
		`{"sessionUpdate":"usage_update","used":40,"size":200}`,
		`{"sessionUpdate":"usage_update","used":400,"size":200}`,
		`{"sessionUpdate":"usage_update","used":50,"size":200,"cost":{"amount":0.125,"currency":"USD"}}`,
		`{"sessionUpdate":"usage_update","used":60,"size":200,"cost":{"amount":3,"currency":"EUR"}}`,
		`{"sessionUpdate":"usage_update","used":70,"size":200,"cost":"free"}`,
	} {
		if err := s.update([]byte(`{"sessionId":"scope","update":` + update + `}`)); err != nil {
			t.Fatal(err)
		}
	}
	if len(events) != 5 || events[0].Kind != "plan" || !slices.Equal(events[0].Plan, []PlanStep{{"Read the worker", "done"}, {"Add the test", "current"}}) ||
		events[1].Kind != "usage" || events[1].ContextUsed != 40 || events[1].ContextWindow != 200 {
		t.Fatal(events)
	}
	for i, e := range events[1:] {
		// The context is no total, and only dollars are a price here.
		if e.TotalTokens != 0 || e.Turn || (e.Cost != nil) != (i == 1) || i == 1 && *e.Cost != (Cost{Micros: 125000}) {
			t.Fatal(i, e)
		}
	}
	// The run record keeps a limited list.
	long := strings.Repeat("é", 500)
	steps := planSteps(slices.Repeat([]PlanStep{{long, "pending"}}, 80))
	if len(steps) != 50 || utf8.RuneCountInString(steps[0].Text) != 300 {
		t.Fatal(len(steps), utf8.RuneCountInString(steps[0].Text))
	}
}

func TestACPSafePermissionAndStructuredInput(t *testing.T) {
	s, _ := acpTranscript("cursor")
	s.id = "scope"
	s.req.current = func() bool { return true }
	s.req.Ask = func(ctx context.Context, questions []Question) (map[string]string, error) {
		if len(questions) != 1 || questions[0].Title != "Select one" {
			t.Fatal(questions)
		}
		return map[string]string{"question": "Yes"}, nil
	}
	ask := func(method, raw string) fields {
		t.Helper()
		result, err := s.request(t.Context(), method, []byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	for _, method := range []string{"terminal/create", "fs/read_text_file", "fs/write_text_file", "cursor/task"} {
		if got := ask(method, `{"sessionId":"scope"}`); got != nil {
			t.Fatal("unadvertised action", method)
		}
	}
	for _, kind := range []string{"execute", "edit", "read", "other"} {
		got := ask("session/request_permission", `{"sessionId":"scope","toolCall":{"kind":"`+kind+`","toolCallId":"request","title":"Run shell command"},"options":[{"optionId":"yes","kind":"allow_once"}]}`)
		if got["outcome"].(fields)["outcome"] != "cancelled" {
			t.Fatal("native action allowed", got)
		}
	}
	for _, tc := range []struct {
		kind, title string
		allowed     bool
	}{
		{"other", "gaterook/list_connections", true},
		{"other", "gaterook-list_connections: list_connections", true},
		{"execute", "gaterook-list_connections: list_connections", false},
		{"other", "gaterook-list_connections: run_shell", false},
		{"other", "gaterook-run_shell: run_shell", false},
		{"other", "another-list_connections: list_connections", false},
		{"other", "gaterook-list_connections", false},
	} {
		got := ask("session/request_permission", `{"sessionId":"scope","toolCall":{"kind":"`+tc.kind+`","toolCallId":"id","title":"`+tc.title+`","status":"pending"},"options":[{"optionId":"forever","kind":"allow_always"},{"optionId":"once","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}]}`)["outcome"].(fields)
		if tc.allowed && got["optionId"] != "once" || !tc.allowed && got["outcome"] != "cancelled" {
			t.Error(tc.kind, tc.title, got)
		}
	}
	const list = `"rawInput":{"ServerName":"gaterook","ToolName":"list_connections","Arguments":{}}`
	for _, tc := range []struct {
		app, call string
		allowed   bool
	}{
		{"antigravity", `"name":"call_mcp_tool",` + list, true},
		{"antigravity", `"name":"call_mcp_tool","rawInput":{"ServerName":"gaterook","ToolName":"run_shell"}`, false},
		{"antigravity", `"name":"call_mcp_tool","rawInput":{"ServerName":"another","ToolName":"list_connections"}`, false},
		{"antigravity", `"name":"call_mcp_tool","rawInput":{"servername":"gaterook","toolname":"list_connections"}`, false},
		{"antigravity", `"name":"call_mcp_tool","rawInput":"list_connections"`, false},
		{"antigravity", `"name":"call_mcp_tool"`, false},
		{"antigravity", `"name":"run_command",` + list, false},
		{"antigravity", `"name":{"text":"call_mcp_tool"},` + list, false},
		{"antigravity", list, false},
		{"copilot", `"name":"call_mcp_tool",` + list, false},
		{"cursor", `"name":"call_mcp_tool",` + list, false},
	} {
		s.spec = providers[tc.app]
		got := ask("session/request_permission", `{"sessionId":"scope","toolCall":{"kind":"execute","toolCallId":"id","title":"MCP Tool list_connections",`+tc.call+`},"options":[{"optionId":"once","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}]}`)["outcome"].(fields)
		if tc.allowed && got["optionId"] != "once" || !tc.allowed && got["outcome"] != "cancelled" {
			t.Error(tc.app, tc.call, got)
		}
	}
	s.spec = providers["cursor"]
	got := ask("cursor/ask_question", `{"sessionId":"scope","questions":[{"id":"question","prompt":"Select one","options":[{"label":"Yes","id":"opt"}]}]}`)
	if got["outcome"].(fields)["outcome"] != "answered" {
		t.Fatal(got)
	}
	s.spec = providers["copilot"]
	got = ask("elicitation/create", `{"sessionId":"scope","mode":"form","requestedSchema":{"type":"object","properties":{"question":{"type":"string","title":"Select one","enum":["Yes","No"]}}}}`)
	if got["action"] != "accept" {
		t.Fatal(got)
	}
	got = ask("elicitation/create", `{"sessionId":"scope","mode":"url","message":"Go here"}`)
	if got["action"] != "decline" {
		t.Fatal(got)
	}
	if _, err := s.request(t.Context(), "session/request_permission", []byte(`{"sessionId":"other"}`)); !errors.Is(err, protocolError) {
		t.Fatal("foreign consent")
	}
}

type recordedCalls struct {
	count atomic.Int32
	live  *atomic.Bool
}

func (service *recordedCalls) Call(ctx context.Context, name string, args json.RawMessage) (string, error) {
	if name != "list_connections" {
		return "", unavailable
	}
	if service.count.Add(1) > 1 {
		service.live.Store(false)
	}
	return "approved view", nil
}

func TestTurnBridgeRechecksRecipientAndDeniesReplay(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	live := &atomic.Bool{}
	live.Store(true)
	service := &recordedCalls{live: live}
	b, _, err := openBridge(ctx, Request{Services: service, current: live.Load}, nil)
	if err != nil {
		t.Fatal(err)
	}
	call := func(data string, origin bool) (int, string) {
		t.Helper()
		req := httptest.NewRequest("POST", b.endpoint(), strings.NewReader(data))
		if origin {
			req.Header.Set("Origin", "https://example.invalid")
		}
		w := httptest.NewRecorder()
		b.ServeHTTP(w, req)
		return w.Code, w.Body.String()
	}
	const initialize = `{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-06-18"},"id":1}`
	if code, _ := call(initialize, true); code != 404 {
		t.Fatal("browser origin accepted")
	}
	resp, e := http.Post(b.endpoint(), "application/json", strings.NewReader(initialize))
	if e != nil {
		t.Fatal(e)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatal("initialize failed")
	}
	_, result := call(`{"jsonrpc":"2.0","method":"tools/list","params":{},"id":2}`, false)
	if !strings.Contains(result, "list_connections") || strings.Contains(result, "workspace_") || service.count.Load() != 0 {
		t.Fatal("discovery side effect or ambient filesystem access", result)
	}
	const operation = `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"list_connections","arguments":{}},"id":3}`
	if _, v := call(operation, false); !strings.Contains(v, "approved view") {
		t.Fatal("missing result")
	}
	call(operation, false)
	if service.count.Load() != 1 {
		t.Fatal("duplicate operation")
	}
	if code, v := call(strings.Replace(operation, "3}", "4}", 1), false); code != 403 || strings.Contains(v, "approved view") {
		t.Fatal("stale result returned", code, v)
	}
	call(strings.Replace(operation, "3}", "5}", 1), false)
	if service.count.Load() != 2 {
		t.Fatal("new operation after revocation")
	}
	cancel()
	if code, _ := call(initialize, false); code != 404 {
		t.Fatal("bridge stayed active")
	}
}

func TestPromptWaitsForTheToolChannel(t *testing.T) {
	b, _, err := openBridge(t.Context(), Request{current: func() bool { return true }}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ready := func(agent string) bool {
		select {
		case <-b.ready(agent):
			return true
		default:
			return false
		}
	}
	for i, step := range []struct {
		method         string
		cursor, others bool
	}{
		{"notifications/initialized", false, false},
		{"tools/list", false, false},
		{"initialize", false, false},
		{"notifications/initialized", true, false},
		{"tools/list", true, true},
		{"notifications/initialized", true, true},
		{"tools/list", true, true},
	} {
		body := fmt.Sprintf(`{"jsonrpc":"2.0","method":%q,"params":{"protocolVersion":"2025-06-18"}`, step.method)
		if !strings.HasPrefix(step.method, "notifications/") {
			body += fmt.Sprintf(`,"id":%d`, i)
		}
		b.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", b.endpoint(), strings.NewReader(body+"}")))
		if ready("cursor") != step.cursor || ready("antigravity") != step.others || ready("copilot") != step.others {
			t.Fatal(i, step.method, "Cursor", ready("cursor"), "Antigravity", ready("antigravity"), "Copilot", ready("copilot"))
		}
	}
}

func TestRunnerIsAskedEachTimeWithoutALogin(t *testing.T) {
	for _, p := range providers {
		dir, asked, answer := temp(t), 0, true
		same := p.current(t.Context(), dir, p.loginState(dir, time.Now()), func() bool {
			asked++
			return answer
		})
		if !same() || !same() || asked != 2 {
			t.Fatal("took an account for granted", p.id, asked)
		}
		if answer = false; same() || asked != 3 {
			t.Fatal("kept an old answer", p.id, asked)
		}
	}
}

func TestCursorAccountIdentity(t *testing.T) {
	const prefix = `{"status":"authenticated","isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true,"dpopKeyProtection":"software","userInfo":{"email":"dev@example.com","firstName":"Dev","userId":`
	parse := func(ids string) (string, error) {
		return parseAccount("cursor", []byte(prefix+ids+`}}`))
	}
	for _, tc := range []struct{ ids, want string }{
		{`123,"teamId":7,"teamName":"Development"`, "dev@example.com\x00123\x007"},
		{`"123","teamId":7`, "dev@example.com\x00123\x007"},
		{`2147483647`, "dev@example.com\x002147483647\x00"},
		{`"old|user-1","teamId":"team-a"`, "dev@example.com\x00old|user-1\x00\"team-a\""},
	} {
		if got, err := parse(tc.ids); err != nil || got != tc.want {
			t.Fatalf("identity for %s: %q, %v", tc.ids, got, err)
		}
	}
	for _, invalid := range []string{`null`, `true`, `{}`, `[]`, `""`, `"bad\u0000id"`, `"bad id"`, `-1`, `0`, `1.2`, `1e2`, `2147483648`, `"0"`, `"001"`} {
		for _, ids := range []string{invalid, `123,"teamId":` + invalid} {
			if got, err := parse(ids); got != "" || !errors.Is(err, identityUnavailable) {
				t.Fatalf("accepted invalid identity %s", ids)
			}
		}
	}
	for _, raw := range []string{
		prefix + `123,"userID":456}}`,
		prefix + `123,"teamId":1,"teamId":2}}`,
		strings.Replace(prefix, `"hasAccessToken":true`, `"hasAccessToken":false`, 1) + `123}}`,
		strings.Replace(prefix, `"hasRefreshToken":true`, `"hasRefreshToken":false`, 1) + `123}}`,
		`{"status":"authenticated","isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true,"message":"Logged in (unable to fetch user details)"}`,
	} {
		if got, err := parseAccount("cursor", []byte(raw)); got != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted an incomplete or conflicting identity")
		}
	}
}

func TestProviderIdentityAndPinnedDownload(t *testing.T) {
	status := func(value string) (string, error) {
		msg := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"result":%s}`, value)
		return parseCopilotStatus([]byte(fmt.Sprintf("Content-Length: %d\r\n\r\n%s", len(msg), msg)))
	}
	if _, err := status(`{"isAuthenticated":true,"login":"example","authType":"user","host":"https://github.com"}`); err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{`{}`, `{"isAuthenticated":false}`, `{"isAuthenticated":true,"login":"example","authType":"env","host":"https://github.com"}`, `{"isAuthenticated":true,"authType":"user","login":"user","host":"https://example.invalid"}`} {
		if _, err := status(value); err == nil {
			t.Fatal("untrusted identity")
		}
	}
	if _, err := parseAccount("cursor", []byte(`{"status":"authenticated","isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true,"userInfo":{"email":"test@example.com","userId":"user-1","teamId":1}}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := parseAccount("cursor", []byte(`{"status":"authenticated","isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true}`)); err == nil {
		t.Fatal("undisclosed recipient")
	}
	if _, err := parseAccount("antigravity", []byte(`{"email":"one@example.com","account":{"email":"two@example.com"}}`)); err == nil {
		t.Fatal("conflicting Google identity")
	}
	if err := unpackCopilot(bytes.NewReader([]byte("damaged")), io.Discard); err == nil {
		t.Fatal("tampered archive")
	}
	if err := Install(t.Context(), "cursor", temp(t)); !errors.Is(err, invalid) {
		t.Fatal("wrong runner selected")
	}
	req := Request{Agent: "cursor", Profile: "scope", Directories: []string{"one", "two"}}
	key := sessionKey(req, "member")
	req.Directories[1] = "three"
	if key == sessionKey(req, "member") || key == sessionKey(req, "new member") {
		t.Fatal("cross-recipient replay")
	}
}
