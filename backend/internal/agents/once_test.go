package agents

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"strings"
	"testing"
)

// A single answer needs no tools, so none may be offered or approved.
func TestOneAnswerHasNoTools(t *testing.T) {
	const thread = "d09948e4-4709-4f83-8810-77aedb25fa18"
	start := func(req Request) (params struct {
		Ephemeral    bool
		DynamicTools []fields
		Config       map[string]any
		ThreadID     string

		DeveloperInstructions string
	}) {
		t.Helper()
		out := new(output)
		s := session{cmd: &exec.Cmd{Dir: "/empty"}, in: out, out: bufio.NewScanner(strings.NewReader(strings.Join([]string{
			`{"id":1,"result":{"thread":{"id":"` + thread + `"}}}`,
			`{"id":2,"result":{"turn":{"id":"turn"}}}`,
			`{"method":"item/completed","params":{"threadId":"` + thread + `","turnId":"turn","item":{"type":"agentMessage","id":"1","text":"Done"}}}`,
			`{"method":"turn/completed","params":{"threadId":"` + thread + `","turn":{"id":"turn","status":"completed"}}}`,
		}, "\n")))}
		req.current = func() bool { return true }
		text := ""
		if err := s.run(t.Context(), req, nil, "key", func(ev Event) { text += ev.Text }); err != nil || text != "Done" {
			t.Fatal(text, err)
		}
		var first struct{ Params json.RawMessage }
		line, _ := out.ReadBytes('\n')
		if json.Unmarshal(line, &first) != nil || json.Unmarshal(first.Params, &params) != nil {
			t.Fatal(string(line))
		}
		return params
	}
	if p := start(Request{Agent: "codex", Prompt: "Hi", Once: true}); !p.Ephemeral || len(p.DynamicTools) != 0 || p.Config["tools.experimental_request_user_input.enabled"] != false {
		t.Fatalf("single answer with tools or a stored thread: %+v", p)
	}
	if p := start(Request{Agent: "codex", Prompt: "Hi"}); p.Ephemeral || len(p.DynamicTools) == 0 || p.Config["tools.experimental_request_user_input.enabled"] != true {
		t.Fatalf("a conversation lost its tools: %+v", p)
	}
	if p := start(Request{Agent: "codex", Prompt: "Merge", Merge: func() error { return nil }}); !p.Ephemeral || len(p.DynamicTools) != 1 || p.DynamicTools[0]["name"] != "workspace_merge" || p.Config["tools.experimental_request_user_input.enabled"] != false {
		t.Fatalf("unexpected merge capabilities: %+v", p)
	}
	ask := func(context.Context, []Question) (map[string]string, error) { return nil, nil }
	for _, c := range []struct{ asks, once, told bool }{{true, false, true}, {false, false, false}, {true, true, false}} {
		req := Request{Agent: "codex", Prompt: "Hi", Once: c.once}
		if c.asks {
			req.Ask = ask
		}
		if p := start(req); strings.Contains(p.DeveloperInstructions, "request_user_input") != c.told {
			t.Fatalf("Codex does not know how to ask, or asks where nobody answers: %+v: %s", c, p.DeveloperInstructions)
		}
	}

	var input bytes.Buffer
	claude := &claudeStream{input: claudeWrite{&input}}
	f := claudeFrame{RequestID: "request"}
	f.Request.Subtype, f.Request.ToolName, f.Request.Input = "can_use_tool", "mcp__gaterook__list_connections", json.RawMessage("{}")
	if err := claude.permission(t.Context(), Request{Once: true, current: func() bool { return true }}, 0, f); err != nil || !strings.Contains(input.String(), `"behavior":"deny"`) {
		t.Fatal(input.String(), err)
	}

	acp, _ := acpTranscript("cursor")
	acp.id = "scope"
	acp.req = Request{Once: true, current: func() bool { return true }}
	got, err := acp.request(t.Context(), "session/request_permission", []byte(`{"sessionId":"scope","toolCall":{"kind":"other","toolCallId":"id","title":"gaterook/list_connections"},"options":[{"optionId":"once","kind":"allow_once"}]}`))
	if err != nil || got["outcome"].(fields)["outcome"] != "cancelled" {
		t.Fatal(got, err)
	}
	if got, err := acp.request(t.Context(), "cursor/ask_question", []byte(`{"sessionId":"scope","questions":[{"id":"question","prompt":"Select one"}]}`)); got != nil || err != nil {
		t.Fatal("asked a question that nobody can answer", got, err)
	}
}

func TestOneAnswerRefusesAccess(t *testing.T) {
	words := func(context.Context) (string, []Picture, error) { return "Hi", nil, nil }
	for name, change := range map[string]func(*Request){
		"folder":       func(r *Request) { r.Directory = "/tmp" },
		"folders":      func(r *Request) { r.Directories = []string{"/tmp"} },
		"services":     func(r *Request) { r.Services = echo{} },
		"conversation": func(r *Request) { r.Session = "previous" },
		"browser": func(r *Request) {
			r.Browser = func(context.Context, string, []byte) (BrowserResult, error) { return BrowserResult{}, nil }
		},
		"a large model":      func(r *Request) { r.Quick, r.Model = true, "gpt-6.3-astra" },
		"a chosen effort":    func(r *Request) { r.Quick, r.Effort = true, "high" },
		"words and a prompt": func(r *Request) { r.Words = words },
		"words and a picture": func(r *Request) {
			r.Words, r.Prompt, r.Pictures = words, "", []Picture{{"image/png", []byte("one")}}
		},
		"words for a chat": func(r *Request) { r.Words, r.Prompt, r.Once = words, "", false },
		"a quick chat":     func(r *Request) { r.Quick, r.Once = true, false },
	} {
		req := Request{Agent: "codex", Binding: "account", Prompt: "Hi", Once: true}
		change(&req)
		if err := Run(t.Context(), req, func(Event) {}); !errors.Is(err, invalid) {
			t.Fatal(name, err)
		}
	}
}

func TestMergeSessionOnlyOffersTheConfirmedAction(t *testing.T) {
	for _, app := range []string{"codex", "claude-desktop", "cursor", "copilot", "antigravity"} {
		calls := 0
		current := true
		r := Request{Agent: app, current: func() bool { return current }, Merge: func() error { calls++; return nil }}
		if tools := r.offered(0); len(tools) != 1 || tools[0]["name"] != "workspace_merge" {
			t.Fatal(app, tools)
		}
		invoke := func(tool, args string, allowed bool) {
			t.Helper()
			_, err := invokeTool(t.Context(), r, nil, tool, []byte(args))
			if (err == nil) != allowed {
				t.Fatal(app, tool, args, err)
			}
		}
		invoke("workspace_command", "{}", false)
		invoke("workspace_merge", `{"target":"main"}`, false)
		invoke("workspace_merge", "null", false)
		invoke("workspace_merge", "{}", true)
		current = false
		invoke("workspace_merge", "{}", false)
		if calls != 1 {
			t.Fatal(app, calls)
		}
	}
}
