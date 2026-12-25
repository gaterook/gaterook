package agents

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsolatedClaudeHandshake(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires signed Claude Desktop and Claude Code installations")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	profile := temp(t)
	app := claudeDiscover(ctx, profile, CachedModels{})
	if !app.Installed || !app.Desktop || !app.CanSignIn || app.Ready || app.Runner != "Claude Code" || app.Binding != "" {
		t.Fatalf("fresh profile must require sign-in: %+v", app)
	}
	exe, err := claudeBinary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	req := Request{current: func() bool { return false }}
	endpoint, port, err := startBridge(ctx, req, nil)
	if err != nil {
		t.Fatal(err)
	}
	// An empty binding grants no provider network egress. Exercise initialize
	// and discovery only, without an inference request or service invocation.
	p, err := openClaude(ctx, exe, profile, temp(t), endpoint, port, req, false)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	info, err := p.initialize()
	if err != nil {
		t.Fatal(err)
	}
	listed := App{ID: claudeID}
	info.populateModels(&listed)
	if info.Account.Email != "" || len(listed.Models) == 0 || listed.DefaultModel == "" || len(listed.UltraModels) == 0 {
		t.Fatal("expected an isolated unsigned model catalog")
	}
	if err = p.bridge(ctx, endpoint); err != nil {
		t.Fatal(err)
	}
	// A single answer gets no server, and its options have to suit the CLI.
	once, err := openClaude(ctx, exe, profile, temp(t), "", 0, Request{Once: true, Session: "d09948e4-4709-4f83-8810-77aedb25fa18"}, false)
	if err != nil {
		t.Fatal(err)
	}
	defer once.close()
	var status struct{ MCPServers []json.RawMessage }
	if _, err = once.initialize(); err != nil {
		t.Fatal(err)
	}
	if err = once.control(fields{"subtype": "mcp_status"}, &status); err != nil || len(status.MCPServers) != 0 {
		t.Fatal("a single answer has tools", status, err)
	}
	if err = claudeProfile(profile); err != nil {
		t.Fatal("CLI-generated profile is not reusable")
	}
	t.Logf("Signed Claude Code %s, %d model choices, managed MCP tools verified without signing in", info.Version, len(listed.Models))
}

// claudeModelStub answers for the model. The first message of a conversation
// says who asks, and a tool result in it that the work is done.
func claudeModelStub(w http.ResponseWriter, r *http.Request, start fields) {
	var ask struct {
		Model    string
		Messages []struct{ Content json.RawMessage }
	}
	if json.NewDecoder(r.Body).Decode(&ask) != nil || len(ask.Messages) == 0 {
		w.WriteHeader(400)
		return
	}
	first, _ := json.Marshal(ask.Messages[0])
	all, _ := json.Marshal(ask.Messages)
	reader := regexp.MustCompile(`READ-(\w+)`).FindStringSubmatch(string(first))
	say := fields{"type": "text", "text": "All read."}
	switch acted := strings.Contains(string(all), `"tool_use"`); {
	case strings.Contains(string(first), "MAIN") && !acted:
		say = start
	case strings.Contains(string(first), "MAIN"):
	case reader != nil && !acted:
		say = fields{"type": "tool_use", "name": "mcp__gaterook__call_tool", "input": fields{"tool": reader[1]}}
	case reader != nil:
		say["text"] = "Answer of " + reader[1] + "."
	}
	w.Header().Set("Content-Type", "text/event-stream")
	send := func(kind string, v fields) {
		v["type"] = kind
		b, _ := json.Marshal(v)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, b)
	}
	send("message_start", fields{"message": fields{"id": "msg_" + rand.Text(), "type": "message", "role": "assistant", "model": ask.Model, "content": []any{}, "usage": fields{"input_tokens": 100, "output_tokens": 1}}})
	reason, parts := "end_turn", []fields{say}
	if many, ok := say["parts"].([]fields); ok {
		parts = many
	}
	for i, part := range parts {
		block, delta := fields{"type": "text", "text": ""}, fields{"type": "text_delta", "text": part["text"]}
		if part["type"] == "tool_use" {
			input, _ := json.Marshal(part["input"])
			reason = "tool_use"
			block = fields{"type": "tool_use", "id": "toolu_" + rand.Text(), "name": part["name"], "input": fields{}}
			delta = fields{"type": "input_json_delta", "partial_json": string(input)}
		}
		send("content_block_start", fields{"index": i, "content_block": block})
		send("content_block_delta", fields{"index": i, "delta": delta})
		send("content_block_stop", fields{"index": i})
	}
	send("message_delta", fields{"delta": fields{"stop_reason": reason}, "usage": fields{"output_tokens": 20}})
	send("message_stop", fields{})
}

// signedClaudeTurn starts a turn of the signed CLI. A stub stands in for the model,
// so this needs no account and nothing leaves the computer.
func signedClaudeTurn(t *testing.T, profile string, req Request, emit func(Event), model http.HandlerFunc) (*claudeStream, chan error) {
	t.Helper()
	p, req := signedClaude(t, profile, req, model)
	turn := make(chan error, 1)
	go func() { turn <- p.turn(t.Context(), req, len(req.Directories), emit) }()
	return p, turn
}
func signedClaude(t *testing.T, profile string, req Request, model http.HandlerFunc) (*claudeStream, Request) {
	t.Helper()
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second+longCall)
	t.Cleanup(cancel)
	exe, err := claudeBinary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	req.Session, req.Model, req.Profile = cmp.Or(req.Session, claudeTestSession), "sonnet", profile
	if !strings.Contains(req.Prompt, "MAIN") {
		req.Prompt = "MAIN"
	}
	files, err := openRoots(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(files.close)
	b, _, err := openBridge(ctx, req, files)
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages" {
			model(w, r)
			return
		}
		r.Host = b.address
		b.ServeHTTP(w, r)
	}))
	t.Cleanup(front.Close)
	port, endpoint := front.Listener.Addr().(*net.TCPAddr).Port, front.URL+b.path
	if req.Once {
		endpoint = ""
	}
	cmd, err := claudeCommand(ctx, exe, profile, temp(t), endpoint, port, req, existing(filepath.Join(profile, "session-"+req.Session)))
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = append(cmd.Env, "ANTHROPIC_BASE_URL="+front.URL, "ANTHROPIC_API_KEY=for-the-stub")
	p, err := startClaude(cmd, cancel)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.close)
	if _, err = p.initialize(); err != nil {
		t.Fatal(err)
	}
	if endpoint != "" {
		if err = p.bridge(ctx, endpoint); err != nil {
			t.Fatal(err)
		}
	}
	return p, req
}

// The signed CLI says what a stopped turn used before it ends.
func TestClaudeStopsWithItsUsage(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	writes, closed := make(chan struct{}), make(chan struct{})
	var log report
	p, req := signedClaude(t, temp(t), log.request(nil), func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `event: message_start
data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"usage":{"input_tokens":100,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

`)
		for range 50 {
			fmt.Fprint(w, `event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Some words of a long answer. "}}

`)
		}
		w.(http.Flusher).Flush()
		close(writes)
		<-r.Context().Done()
		close(closed)
	})
	turn := make(chan error, 1)
	go func() { turn <- p.turn(ctx, req, 0, log.emit) }()
	<-writes
	time.Sleep(200 * time.Millisecond)
	stop()
	began := time.Now()
	if err := ends(t, turn); err != context.Canceled || time.Since(began) > 900*time.Millisecond {
		t.Fatal("the turn had to be killed", err, time.Since(began))
	}
	<-closed
	if u := log.usage; u.InputTokens != 100 || u.OutputTokens < 50 || u.Cost == nil || u.Cost.Partial || u.Cost.Micros == 0 || len(log.main) != 0 {
		t.Fatal(u, u.Cost, log.main)
	}
}

// The signed CLI starts subagents under GateRook's own policy.
func TestClaudeSubagentsUnderThePolicy(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	agent := func(name string) fields {
		return fields{"type": "tool_use", "name": "Agent", "input": fields{"description": "Read " + name, "prompt": "READ-" + name, "subagent_type": "general-purpose"}}
	}
	run := func(t *testing.T, ultra bool, start fields, meanwhile func(stop func(string) error, log *report, asked, dropped chan string)) string {
		var log report
		asked, dropped := make(chan string, 10), make(chan string, 10)
		req := log.request(func(ctx context.Context, _ string, raw json.RawMessage) (string, error) {
			var call struct{ Tool string }
			json.Unmarshal(raw, &call)
			asked <- call.Tool
			if call.Tool == "forever" {
				<-ctx.Done()
				dropped <- call.Tool
				return "", ctx.Err()
			}
			return "rows", nil
		})
		req.Ultra = ultra
		p, turn := signedClaudeTurn(t, temp(t), req, log.emit, func(w http.ResponseWriter, r *http.Request) { claudeModelStub(w, r, start) })
		meanwhile(req.stopper(p.stop), &log, asked, dropped)
		if err := ends(t, turn); err != nil {
			t.Fatal(err, log.summary(), log.main)
		}
		if len(log.main) == 0 || log.main[len(log.main)-1] != "All read." || log.usage.TotalTokens == 0 {
			t.Fatal(log.main, log.usage)
		}
		return log.summary()
	}
	t.Run("stop one of two", func(t *testing.T) {
		t.Parallel()
		got := run(t, false, fields{"parts": []fields{agent("one"), agent("forever")}}, func(stop func(string) error, log *report, asked, dropped chan string) {
			for range 2 {
				<-asked
			}
			if err := stop(log.row(t, "Read forever", "working").ID); err != nil {
				t.Fatal(err)
			}
			select {
			case <-dropped:
			case <-time.After(5 * time.Second):
				t.Error("the call of a stopped subagent goes on")
			}
		})
		if got != `Read one: finished, 1 [used one] "Answer of one."`+"\n"+`Read forever: stopped, 0 [] ""` {
			t.Fatal(got)
		}
	})
	t.Run("workflow", func(t *testing.T) {
		t.Parallel()
		script := "export const meta = { name: 'two', description: 'Two readers', phases: [{ title: 'Read' }] }\nreturn await parallel(['one', 'two'].map((n) => () => agent('READ-' + n, { label: n, phase: 'Read' })))"
		got := run(t, true, fields{"type": "tool_use", "name": "Workflow", "input": fields{"script": script}}, func(_ func(string) error, _ *report, asked, _ chan string) {
			for range 2 {
				<-asked
			}
		})
		if !strings.Contains(got, ": finished, 2 [used ") || strings.Contains(got, "\n") {
			t.Fatal(got)
		}
	})
}

// claudeSignedIn puts a made-up account into a profile.
func claudeSignedIn(t *testing.T, profile, name string, until ...time.Time) {
	t.Helper()
	login := fields{"accessToken": "made-up", "refreshToken": "made-up", "expiresAt": time.Now().Add(time.Hour).UnixMilli(), "scopes": []string{"user:inference", "user:profile"}, "subscriptionType": "max"}
	for _, end := range until {
		login["refreshTokenExpiresAt"] = end.UnixMilli()
	}
	for file, content := range map[string]fields{
		".credentials.json": {"claudeAiOauth": login},
		".claude.json":      {"oauthAccount": fields{"accountUuid": "00000000-0000-4000-8000-000000000001", "emailAddress": name + "@example.org", "organizationUuid": "00000000-0000-4000-8000-0000000000aa", "organizationName": "Example"}},
	} {
		raw, _ := json.Marshal(content)
		if err := os.WriteFile(filepath.Join(profile, file), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func claudeSignedOut(t *testing.T, profile string) {
	t.Helper()
	if err := os.Remove(filepath.Join(profile, ".credentials.json")); err != nil {
		t.Fatal(err)
	}
}

func TestClaudeVersion(t *testing.T) {
	for version, want := range map[string]bool{"2.0.0": true, "2.1.332": true, "3.0.0": true, "10.2.1": true, "1.9.9": false, "0.2.9": false, "2.1": false, "02.1.0": false, "2.1.332 beta": false, "": false} {
		if claudeVersion.MatchString(version) != want {
			t.Error(version)
		}
	}
}

func TestClaudeAccountState(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("only macOS tells the state of a file")
	}
	dir := temp(t)
	claudeSignedIn(t, dir, "one")
	id := claudeIdentity{ConfigDirectory: dir, Email: "one@example.org", APIProvider: "firstParty", AuthMethod: "claude.ai", LoggedIn: true}
	first := id.state(dir)
	if first == "" || id.state(dir) != first {
		t.Fatal("unchanged files need another check")
	}
	for _, name := range []string{".claude.json", ".credentials.json"} {
		before, path := id.state(dir), filepath.Join(dir, name)
		raw, err := os.ReadFile(path)
		if err != nil || os.WriteFile(path, raw, 0600) != nil {
			t.Fatal("cannot rewrite", name)
		}
		if after := id.state(dir); after == "" || after == before {
			t.Fatal("goes unnoticed when rewritten:", name)
		}
	}
	ended := id
	ended.LoginExpiresAt = []byte("1")
	if ended.state(dir) != "" {
		t.Fatal("a login that has ended needs no check")
	}
	settings := filepath.Join(dir, "settings.json")
	if os.WriteFile(settings, []byte("{}"), 0600) != nil || id.state(dir) != "" || os.Remove(settings) != nil || id.state(dir) == "" {
		t.Fatal("added configuration needs no check")
	}
	claudeSignedOut(t, dir)
	if id.state(dir) != "" {
		t.Fatal("a profile without a login needs no check")
	}
}

// The signed CLI itself says whose account a profile has, and it is asked again
// only after a change. The account is made up, so nothing leaves the computer.
func TestClaudeNoticesAnotherAccount(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	exe, err := claudeBinary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	profile := temp(t)
	claudeSignedIn(t, profile, "one")
	account, err := claudeStatus(t.Context(), exe, profile)
	if err != nil || account.Email != "one@example.org" {
		t.Fatal(account, err)
	}
	ctx, stop := context.WithCancel(t.Context())
	current := account.current(ctx, exe, profile)
	// The CLI gets a scratch folder in the profile each time it is asked.
	touched := func() time.Time {
		st, err := os.Stat(profile)
		if err != nil {
			t.Fatal(err)
		}
		return st.ModTime()
	}
	for _, step := range []struct {
		name   string
		change func()
		want   bool
	}{
		{"same files", func() {}, true},
		{"rewritten files", func() { claudeSignedIn(t, profile, "one") }, true},
		{"another account", func() { claudeSignedIn(t, profile, "two") }, false},
		{"the first account again", func() { claudeSignedIn(t, profile, "one") }, true},
		{"signed out", func() { claudeSignedOut(t, profile) }, false},
		{"signed in again", func() { claudeSignedIn(t, profile, "one") }, true},
	} {
		step.change()
		// The CLI may complete new files when it first reads them.
		var asked []bool
		for range 3 {
			before, start := touched(), time.Now()
			if current() != step.want {
				t.Fatal(step.name)
			}
			asked = append(asked, touched() != before)
			t.Log(step.name, time.Since(start).Round(time.Millisecond/10))
		}
		if !asked[0] || asked[2] == step.want {
			t.Error(step.name, "asked the CLI:", asked)
		}
	}
	if stop(); current() {
		t.Error("a stopped turn still has its account")
	}
}

// The end of a login is no change of a file. The CLI names it beforehand.
func TestClaudeLoginEnds(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	exe, err := claudeBinary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	profile, end := temp(t), time.Now().Add(2*time.Second)
	claudeSignedIn(t, profile, "one", end)
	account, err := claudeStatus(t.Context(), exe, profile)
	if err != nil {
		t.Fatal(err)
	}
	current := account.current(t.Context(), exe, profile)
	if !current() || !current() || time.Now().After(end) {
		t.Fatal("the login has not ended yet")
	}
	time.Sleep(time.Until(end) + 10*time.Millisecond)
	if current() {
		t.Fatal("the login has ended")
	}
}

// Another account ends the turn, and what a tool has returned stays here.
func TestClaudeTurnStopsWithItsAccount(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	for _, tc := range []struct {
		name   string
		change func(t *testing.T, profile string)
		goesOn bool
	}{
		{"same account", func(t *testing.T, profile string) { claudeSignedIn(t, profile, "one") }, true},
		{"another account", func(t *testing.T, profile string) { claudeSignedIn(t, profile, "two") }, false},
		{"signed out", claudeSignedOut, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			exe, err := claudeBinary(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			profile := temp(t)
			claudeSignedIn(t, profile, "one")
			account, err := claudeStatus(t.Context(), exe, profile)
			if err != nil {
				t.Fatal(err)
			}
			var log report
			var released atomic.Bool
			req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
				tc.change(t, profile)
				return "private rows", nil
			})
			req.current = account.current(t.Context(), exe, profile)
			_, turn := signedClaudeTurn(t, profile, req, log.emit, func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if bytes.Contains(body, []byte("private rows")) {
					released.Store(true)
				}
				r.Body = io.NopCloser(bytes.NewReader(body))
				claudeModelStub(w, r, fields{"type": "tool_use", "name": "mcp__gaterook__call_tool", "input": fields{"tool": "rows"}})
			})
			err = ends(t, turn)
			if tc.goesOn && err != nil || !tc.goesOn && err != accountChanged || released.Load() != tc.goesOn {
				t.Fatal(err, released.Load(), log.main)
			}
		})
	}
}

// Claude Code continues a saved session with the model of its last turn unless
// one is named. The effort returns to the model's own without a name.
func TestClaudeNamesTheModelOfASavedSession(t *testing.T) {
	for _, tc := range []struct {
		req    Request
		resume bool
		want   string
	}{
		{Request{}, false, ""},
		{Request{}, true, "--model default"},
		{Request{Effort: "high"}, true, "--model default --effort high"},
		{Request{Model: "sonnet"}, true, "--model sonnet"},
		{Request{Model: "sonnet", Effort: "low"}, false, "--model sonnet --effort low"},
		{Request{Fast: true}, true, `--model default --settings {"fastMode":true}`},
		{Request{Model: "opus", Effort: "xhigh", Fast: true, Ultra: true}, false, `--model opus --effort xhigh --settings {"fastMode":true,"ultracode":true}`},
	} {
		if got := strings.Join(tc.req.claudeModel(tc.resume), " "); got != tc.want {
			t.Errorf("%+v: %q", tc, got)
		}
	}
}

func TestClaudeIdentityAndProfile(t *testing.T) {
	dir := temp(t)
	now := time.Now()
	id := claudeIdentity{ConfigDirectory: dir, Email: "example@example.org", APIProvider: "firstParty", AuthMethod: "claude.ai", LoggedIn: true}
	if !id.valid(dir, now) {
		t.Fatal("valid isolated identity rejected")
	}
	for _, change := range []func(*claudeIdentity){
		func(i *claudeIdentity) { i.LoggedIn = false },
		func(i *claudeIdentity) { i.APIProvider = "other" },
		func(i *claudeIdentity) { i.ConfigDirectory = dir + "-external" },
		func(i *claudeIdentity) { i.Email = "untrusted\nuser@example.org" },
		func(i *claudeIdentity) { i.AuthMethod = "apiKey" },
		func(i *claudeIdentity) { i.LoginExpiresAt = []byte("1") },
	} {
		next := id
		change(&next)
		if next.valid(dir, now) {
			t.Fatal("unverified or stale identity accepted")
		}
	}
	if os.Symlink(filepath.Join(dir, "elsewhere"), filepath.Join(dir, ".credentials.json")) != nil {
		t.Fatal("symlink")
	}
	if claudeProfile(dir) == nil {
		t.Fatal("credential symlink accepted")
	}
}

type claudeWrite struct{ io.Writer }

func (claudeWrite) Close() error { return nil }
func TestClaudeSessionIsolation(t *testing.T) {
	id := "d09948e4-4709-4f83-8810-77aedb25fa18"
	result := `{"type":"result","session_id":"` + id + `","subtype":"success","result":"Done","usage":{"input_tokens":8,"output_tokens":4}}`
	for _, test := range []struct {
		response   string
		active, ok bool
	}{
		{result, true, true},
		{result, false, false},
		{strings.Replace(result, id, "other", 1), true, false},
		{strings.Replace(result, "success", "failed", 1), true, false},
	} {
		var input bytes.Buffer
		p := &claudeStream{input: claudeWrite{&input}, lines: bufio.NewScanner(strings.NewReader(test.response))}
		var events []Event
		req := Request{Session: id, Prompt: "test", current: func() bool { return test.active }}
		err := p.turn(t.Context(), req, 0, func(e Event) { events = append(events, e) })
		// A turn that failed says what it used, never what it answered.
		used := test.active && strings.Contains(test.response, id)
		if (err == nil) != test.ok || !test.ok && (len(events) > 0 != used || used && (len(events) != 1 || events[0].Kind != "usage")) || !test.active && input.Len() != 0 {
			t.Fatal("invalid session result", events)
		}
		if test.ok && (len(events) != 2 || events[0].TotalTokens != 12 || events[1].Text != "Done") {
			t.Fatal("invalid usage or message")
		}
	}
}
func TestClaudeContextComesFromTheLastMainReply(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	reply := func(parent, model string, input, cached, output int) string {
		return fmt.Sprintf(`{"type":"assistant","session_id":%q,"parent_tool_use_id":%s,"message":{"model":%q,"usage":{"input_tokens":%d,"cache_read_input_tokens":%d,"cache_creation_input_tokens":1,"output_tokens":%d}}}`, id, parent, model, input, cached, output)
	}
	result := func(models string) string {
		return `{"type":"result","session_id":"` + id + `","subtype":"success","result":"Done","usage":{"input_tokens":100,"cache_read_input_tokens":750,"cache_creation_input_tokens":50,"output_tokens":90},"modelUsage":` + models + `}`
	}
	for _, test := range []struct {
		name         string
		frames       []string
		used, window int64
	}{
		{"last main reply", []string{reply("null", "opus", 5, 50, 4), reply("null", "opus", 10, 80, 9), reply(`"tool"`, "haiku", 7, 7, 7), result(`{"opus":{"contextWindow":200},"haiku":{"contextWindow":50}}`)}, 100, 200},
		{"no window", []string{reply("null", "opus", 10, 80, 9), result(`{}`)}, 0, 0},
		{"another model", []string{reply("null", "opus", 10, 80, 9), result(`{"haiku":{"contextWindow":50}}`)}, 0, 0},
		{"larger than the window", []string{reply("null", "opus", 10, 800, 9), result(`{"opus":{"contextWindow":200}}`)}, 0, 0},
		{"no reply", []string{result(`{"opus":{"contextWindow":200}}`)}, 0, 0},
	} {
		p := &claudeStream{input: claudeWrite{new(bytes.Buffer)}, lines: bufio.NewScanner(strings.NewReader(strings.Join(test.frames, "\n")))}
		var got Event
		err := p.turn(t.Context(), Request{Session: id, Prompt: "test", current: func() bool { return true }}, 0, func(e Event) {
			if e.Kind == "usage" {
				got = e
			}
		})
		if err != nil || got.TotalTokens != 990 || got.ContextUsed != test.used || got.ContextWindow != test.window {
			t.Fatal(test.name, got.TotalTokens, got.ContextUsed, got.ContextWindow, err)
		}
		if got.InputTokens != 900 || got.OutputTokens != 90 || got.CachedTokens != 750 || got.CacheWrites == nil || *got.CacheWrites != 50 {
			t.Fatal(test.name, got.InputTokens, got.OutputTokens, got.CachedTokens, got.CacheWrites)
		}
	}
}
func TestClaudeOnlyManagedTools(t *testing.T) {
	for _, test := range []struct {
		name           string
		current, allow bool
		req            Request
	}{
		{"Bash", true, false, Request{}},
		{"mcp__another__list_connections", true, false, Request{}},
		{"mcp__gaterook__workspace_write", true, false, Request{}},
		{"mcp__gaterook__list_connections", false, false, Request{}},
		{"mcp__gaterook__list_connections", true, true, Request{}},
		{"mcp__gaterook__Agent", true, false, Request{Ultra: true}},
		{"Agent", true, true, Request{}},
		{"Task", true, true, Request{}},
		{"Agent", false, false, Request{}},
		{"Workflow", true, false, Request{}},
		{"Workflow", true, true, Request{Ultra: true}},
		{"Workflow", false, false, Request{Ultra: true}},
		{"Agent", true, false, Request{Once: true, Ultra: true}},
		{"Workflow", true, false, Request{Once: true, Ultra: true}},
	} {
		var input bytes.Buffer
		p := &claudeStream{input: claudeWrite{&input}}
		f := claudeFrame{RequestID: "request"}
		f.Request.Subtype = "can_use_tool"
		f.Request.ToolName = test.name
		f.Request.Input = json.RawMessage("{}")
		test.req.current = func() bool { return test.current }
		if e := p.permission(t.Context(), test.req, 0, f); e != nil {
			t.Fatal(e)
		}
		if strings.Contains(input.String(), `"behavior":"allow"`) != test.allow {
			t.Fatal("untrusted tool permission", test.name, test.current, test.req.Ultra, test.req.Once)
		}
	}
}

// The signature is not checked again until the file changes, and then it is.
func TestClaudeRunnerIsKnownUntilItsFileChanges(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	exe, err := claudeBinary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(temp(t), "claude")
	cloned(t, exe, program)
	for _, want := range []bool{true, false, true} {
		for range 2 {
			start := time.Now()
			if verifiedClaudeCLI(t.Context(), program) != want {
				t.Fatal("expected", want)
			}
			t.Log(want, time.Since(start).Round(time.Millisecond/10))
		}
		flipped(t, program)
	}
}

func TestClaudeRunnerIdentity(t *testing.T) {
	other := filepath.Join(temp(t), "claude")
	if os.WriteFile(other, []byte("unsigned"), 0700) != nil || claudeLocate(t.Context(), other) == nil {
		t.Fatal("unverified runner accepted")
	}
	var i claudeInfo
	if json.Unmarshal([]byte(`{"account":{"email":"user@example.org","apiProvider":"firstParty","tokenSource":"login"},"models":[{"value":"default","supportedEffortLevels":["low"]},{"value":"opus","supportedEffortLevels":["high","max","other"]},{"value":"unknown model"}]}`), &i) != nil {
		t.Fatal("invalid fixture")
	}
	if !i.matches(claudeIdentity{Email: "user@example.org"}) || i.matches(claudeIdentity{Email: "other@example.org"}) {
		t.Fatal("identity mismatch")
	}
	i.Account.TokenSource = "none"
	if i.matches(claudeIdentity{Email: "user@example.org"}) {
		t.Fatal("signed-out runner accepted")
	}
	app := App{ID: claudeID}
	i.populateModels(&app)
	if !slices.Equal(app.Models, []string{"opus"}) || !app.Offers("opus", "high", false, false) || !app.Offers("opus", "max", false, false) || app.Offers("opus", "low", false, false) || app.Offers("opus", "other", false, false) {
		t.Fatal("invalid runner settings", app)
	}
	if !app.Offers("", "low", false, false) || app.Offers("", "high", false, false) || app.Offers("sonnet", "", false, false) {
		t.Fatal("default effort mismatch", app)
	}
}

func TestClaudeModelCatalog(t *testing.T) {
	var info claudeInfo
	if err := json.Unmarshal([]byte(`{"models":[
		{"value":"default","supportedEffortLevels":["low"]},
		{"value":"opus[1m]","displayName":"Opus (1M context)","resolvedModel":"claude-opus-5[1m]","supportedEffortLevels":["high","high","max"]},
		{"value":"opus[1m]","displayName":"Duplicate","supportedEffortLevels":["medium"]},
		{"value":"sonnet","displayName":"Sonnet","description":"Sonnet 4.6 for long sessions, private detail"},
		{"value":"claude-haiku-4-5-20251001","displayName":"Haiku"},
		{"value":"fable","displayName":"Fable","resolvedModel":"claude-opus-5","description":"Fable 4.6 private detail"},
		{"value":"other","hidden":true,"supportedEffortLevels":["max"]},
		{"value":"--flag"},{"value":"opus[2m]"},{"value":"opus[1m][1m]"}
	]}`), &info); err != nil {
		t.Fatal(err)
	}
	app := App{ID: claudeID}
	info.populateModels(&app)
	if strings.Join(app.Models, ",") != "opus[1m],sonnet,claude-haiku-4-5-20251001,fable" ||
		app.ModelLabels["opus[1m]"] != "Opus 5 (1M context)" || app.ModelLabels["sonnet"] != "Sonnet 4.6" ||
		app.ModelLabels["claude-haiku-4-5-20251001"] != "Haiku 4.5" || app.ModelLabels["fable"] != "Fable" {
		t.Fatal("unexpected model labels", app)
	}
	if strings.Join(app.Efforts, ",") != "low" || strings.Join(app.ModelEfforts["opus[1m]"], ",") != "high,max" {
		t.Fatal("incorrect default or model efforts", app)
	}
	wire, err := json.Marshal(app)
	if err != nil || strings.Contains(string(wire), "private detail") || strings.Contains(string(wire), "claude-opus-5") {
		t.Fatal("additional provider data exported")
	}
}

func TestClaudeModesOfAnAccount(t *testing.T) {
	const models = `{"models":[
		{"value":"default","resolvedModel":"claude-%s","supportedEffortLevels":["high"]},
		{"value":"opus","resolvedModel":"claude-opus-5-6","supportsFastMode":true,"supportedEffortLevels":["high","xhigh"]},
		{"value":"fable","resolvedModel":"claude-fable-5-2","supportedEffortLevels":["high","xhigh"]},
		{"value":"haiku","resolvedModel":"claude-haiku-5-5","supportedEffortLevels":["high"]},
		{"value":"sonnet","hidden":true,"resolvedModel":"claude-sonnet-5-6","supportsFastMode":true,"supportedEffortLevels":["xhigh"]}
	],"fast_mode_state":%q,"fast_mode_disabled_reason":%q}`
	for _, tc := range []struct {
		used, state, reason string
		applied             *claudeApplied
		usual               string
		fast, ultra         []string
	}{
		{"opus-5-6", "on", "", &claudeApplied{Model: "claude-opus-5-6", UltracodeAvailable: true}, "opus", []string{"opus"}, []string{"opus", "fable"}},
		{"opus-5-6", "cooldown", "", nil, "opus", []string{"opus"}, nil},
		// The reason is about this session or its model only.
		{"haiku-5-5", "off", "sdk_opt_in_required", &claudeApplied{Model: "claude-haiku-5-5"}, "haiku", []string{"opus"}, []string{"opus", "fable"}},
		{"haiku-5-5", "off", "model_not_allowed", nil, "haiku", []string{"opus"}, nil},
		// The model could, so the account may not.
		{"fable-5-2", "off", "org_disabled", &claudeApplied{Model: "claude-fable-5-2"}, "fable", nil, nil},
		{"unlisted-1", "", "", nil, "", nil, nil},
		{"opus-5-6", "unknown", "", nil, "opus", nil, nil},
	} {
		var info claudeInfo
		if err := json.Unmarshal(fmt.Appendf(nil, models, tc.used, tc.state, tc.reason), &info); err != nil {
			t.Fatal(err)
		}
		info.applied = tc.applied
		app := App{ID: claudeID}
		info.populateModels(&app)
		if app.DefaultModel != tc.usual || !slices.Equal(app.FastModels, tc.fast) || !slices.Equal(app.UltraModels, tc.ultra) {
			t.Errorf("%+v: %q %q %q", tc, app.DefaultModel, app.FastModels, app.UltraModels)
		}
		// The default stands for the model behind it.
		if app.Offers("", "", true, false) != slices.Contains(tc.fast, tc.usual) || app.Offers("", "", false, true) != slices.Contains(tc.ultra, tc.usual) {
			t.Errorf("%+v: modes of the default", tc)
		}
		if app.Offers("haiku", "", true, false) || app.Offers("haiku", "", false, true) || app.Offers("sonnet", "", false, false) {
			t.Errorf("%+v: offered what the account lacks", tc)
		}
	}
}
