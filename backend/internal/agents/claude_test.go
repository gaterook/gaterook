package agents

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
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
	models, _ := info.options("")
	if info.Account.Email != "" || len(models) == 0 {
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
	t.Logf("Signed Claude Code %s, %d model choices, managed MCP tools verified without signing in", info.Version, len(models))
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
	}{
		{"Bash", true, false}, {"mcp__another__list_connections", true, false}, {"mcp__gaterook__workspace_write", true, false}, {"mcp__gaterook__list_connections", false, false}, {"mcp__gaterook__list_connections", true, true},
	} {
		var input bytes.Buffer
		p := &claudeStream{input: claudeWrite{&input}}
		f := claudeFrame{RequestID: "request"}
		f.Request.Subtype = "can_use_tool"
		f.Request.ToolName = test.name
		f.Request.Input = json.RawMessage("{}")
		if e := p.permission(Request{current: func() bool { return test.current }}, 0, f); e != nil {
			t.Fatal(e)
		}
		if strings.Contains(input.String(), `"behavior":"allow"`) != test.allow {
			t.Fatal("untrusted tool permission")
		}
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
	models, levels := i.options("opus")
	if len(models) != 1 || models[0] != "opus" || strings.Join(levels, ",") != "high,max" {
		t.Fatal("invalid runner settings")
	}
	_, defaults := i.options("")
	if strings.Join(defaults, ",") != "low" {
		t.Fatal("default effort mismatch")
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
	_, levels := info.options("opus[1m]")
	if strings.Join(levels, ",") != "high,max" {
		t.Fatal("runner and discovery disagree")
	}
	wire, err := json.Marshal(app)
	if err != nil || strings.Contains(string(wire), "private detail") || strings.Contains(string(wire), "claude-opus-5") {
		t.Fatal("additional provider data exported")
	}
}
