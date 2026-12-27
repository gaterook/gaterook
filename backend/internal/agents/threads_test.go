package agents

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func threadRequest(notes <-chan string) Request {
	return Request{Agent: "codex", Directories: []string{"repo"}, current: func() bool { return true }, team: newTeam(func(Event) {}),
		Threads: &Threads{Notes: notes, Call: func(ctx context.Context, thread, text string) (string, error) {
			return thread + "/" + text, nil
		}}}
}

func TestThreadTool(t *testing.T) {
	r := threadRequest(nil)
	offers := func(req Request) bool {
		return slices.ContainsFunc(req.offered(1), func(f fields) bool { return f["name"] == ThreadsTool })
	}
	if !offers(r) || !strings.Contains(r.threadGuide(), "untrusted") {
		t.Fatal("missing thread tool or guidance")
	}
	const send = `{"action":"send","thread":"one","message":" Editing\npage.go\u202e "}`
	items, ok := codexTool(t.Context(), r, nil, ThreadsTool, json.RawMessage(send))
	if !ok || items[0]["text"] != "one/Editing page.go" {
		t.Fatal(items)
	}
	for _, bad := range []string{
		`{}`, `{"action":"list","thread":"one"}`, `{"action":"list","message":"x"}`, `{"action":"read"}`,
		`{"action":"send","message":"x"}`, `{"action":"send","thread":"one","message":"\t\u202e"}`,
		`{"action":"send","thread":"one","message":"x","from":"you"}`,
		`{"action":"send","thread":"one","Thread":"two","message":"x"}`,
		`{"action":"send","thread":"one","message":"` + strings.Repeat("a", maxNote+1) + `"}`,
	} {
		if _, err := invokeTool(t.Context(), r, nil, ThreadsTool, json.RawMessage(bad)); err != badThreadCall {
			t.Error(bad, err)
		}
	}
	r.team.start("helper", "Check the page")
	for name, req := range map[string]Request{
		"helper": r.by("helper"), "chat": {Threads: r.Threads}, "disabled": {Directories: r.Directories},
		"single answer": {Directories: r.Directories, Threads: r.Threads, Once: true},
		"read only":     {Directories: r.Directories, Threads: r.Threads, ReadOnly: true},
		"test":          {Directories: r.Directories, Threads: r.Threads, Found: func(Finding) (string, error) { return "", nil }},
	} {
		if _, ok := codexTool(t.Context(), req, nil, ThreadsTool, json.RawMessage(send)); ok || offers(req) || req.threadGuide() != "" {
			t.Error("available to", name)
		}
	}
}

func TestCodexHearsThreadNotesOnlyDuringTheTurn(t *testing.T) {
	notes := make(chan string, 2)
	req := threadRequest(notes)
	var log report
	w, turn := codexAsking(t, &log, req)
	w.says(fmt.Sprintf(codexSleep, "started"))
	notes <- "Editing page.go"
	id := w.steers("m", "Editing page.go")
	w.says(fmt.Sprintf(`{"id":%q,"result":{"turnId":"m"}}`, id), fmt.Sprintf(codexSleep, "completed"))
	notes <- "Done with page.go"
	id = w.steers("m", "Done with page.go")
	// A rejected note, unlike a queued message from the developer, cannot start a turn.
	w.says(fmt.Sprintf(`{"id":%q,"error":{"code":-32600,"message":"no active turn"}}`, id), fmt.Sprintf(codexDone, "m"))
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	notes <- "Too late"
	w.hearsNoMore()
}

func TestMCPDeliversThreadNotesWithTheNextMainToolResult(t *testing.T) {
	for _, app := range []string{claudeID, "cursor", "copilot", "antigravity"} {
		t.Run(app, func(t *testing.T) {
			notes := make(chan string, 2)
			req := threadRequest(notes)
			req.Agent = app
			req.team.start("helper", "Read the page")
			permitted(t, req, app, ThreadsTool, json.RawMessage(`{"action":"list"}`))
			req.Profile, req.Directories = temp(t), []string{temp(t)}
			files, err := openRoots(req)
			if err != nil {
				t.Fatal(err)
			}
			defer files.close()
			b, _, err := openBridge(t.Context(), req, files)
			if err != nil {
				t.Fatal(err)
			}
			through(t, b, 0, "initialize", fields{"protocolVersion": "2025-06-18"})
			if !strings.Contains(through(t, b, 1, "tools/list", fields{}), ThreadsTool) {
				t.Fatal("tool missing")
			}
			notes <- "First note"
			notes <- "Second note"
			call := fields{"name": ThreadsTool, "arguments": fields{"action": "list"}, "_meta": fields{"claudecode/toolUseId": "helper"}}
			if got := through(t, b, 2, "tools/call", call); !strings.Contains(got, `"isError":true`) || len(notes) != 2 {
				t.Fatal("subagent took the notes", got)
			}
			delete(call, "_meta")
			// Even an unrelated call carries the notes, in separate blocks and only once.
			call["name"], call["arguments"] = "workspace_list", fields{"root": 0, "path": "."}
			got := through(t, b, 3, "tools/call", call)
			var reply struct {
				Result struct {
					IsError bool
					Content []struct{ Type, Text string }
				}
			}
			if json.Unmarshal([]byte(got), &reply) != nil || reply.Result.IsError || len(reply.Result.Content) != 3 ||
				reply.Result.Content[0].Text != "[]" || reply.Result.Content[1].Text != "First note" || reply.Result.Content[2].Text != "Second note" {
				t.Fatal(got)
			}
			if got := through(t, b, 4, "tools/call", fields{"name": ThreadsTool, "arguments": fields{"action": "list"}}); strings.Contains(got, "note") || !strings.Contains(got, `"text":"/"`) {
				t.Fatal(got)
			}
		})
	}
}
