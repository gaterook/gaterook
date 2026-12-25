package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	declinedChild = "3b56ab30-728c-43cf-88e7-c0a7333e3f15"
	declinedInner = "8a338ddf-1f0e-4a5c-9d57-2b6f0f4f7a10"
)

// asksForItsOwn is a command of the app itself, which GateRook always declines.
func (w *wire) asksForItsOwn(call string) {
	w.t.Helper()
	w.says(fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"method":"session/request_permission","params":{"sessionId":"main","toolCall":{"toolCallId":%q,"name":"run_command","kind":"execute","title":"ls"},"options":[{"optionId":"allow","kind":"allow_once"},{"optionId":"deny","kind":"reject_once"}]}}`, "ask "+call, call))
	w.hears(`"id":"ask `+call, `"cancelled"`)
}

func acpEnds(prompt int) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":{"stopReason":"end_turn"}}`, prompt)
}

func TestAntigravityGoesOnAfterADeclinedTool(t *testing.T) {
	var log report
	w, s, turn := acpTurn(t, "antigravity", log.request(rowsService), log.emit)
	s.records = &antigravityRecords{main: "main", known: map[string]antigravityChild{declinedChild: {parent: "main"}, declinedInner: {parent: declinedChild}}}
	// The next call is given up together with the declined one, so only a text shows that
	// the agent went on by itself.
	w.says(acpUpdates("main", acpText("I list the files.")))
	w.asksForItsOwn("own")
	w.says(acpUpdates("main", `{"sessionUpdate":"tool_call","toolCallId":"next","title":"Read","status":"failed"}`), acpEnds(1))
	w.hears(`"id":2`, `"session/prompt"`, "one of your built-in tools, which ended your turn", "neither decided nor canceled anything", "Use the gaterook MCP tools")
	// A subagent stops without a report, whatever its agent says meanwhile.
	w.asksForItsOwn(declinedChild + ":a")
	w.asksForItsOwn(declinedChild + ":b")
	w.says(acpUpdates("main", acpText("I wait for the reader.")), acpEnds(2))
	w.hears(`"id":3`, `"session/prompt"`, "these subagents, which stopped them: "+declinedChild+". Send each of them a message")
	// The agent has no way to write to a subagent of its subagent.
	w.asksForItsOwn(declinedInner + ":a")
	w.says(acpEnds(3))
	w.hears(`"id":4`, `"session/prompt"`, declinedInner+" (only "+declinedChild+" can reach it). Send")
	w.asksForItsOwn("another")
	w.says(acpUpdates("main", acpText("Done.")), acpEnds(4))
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	w.hearsNoMore()
	if !slices.Equal(log.main, []string{"I list the files.", "I wait for the reader.", "Done."}) {
		t.Fatalf("%q", log.main)
	}
}

func TestAntigravityThatKeepsToItsOwnToolsStops(t *testing.T) {
	var log report
	w, _, turn := acpTurn(t, "antigravity", log.request(rowsService), log.emit)
	for i := range maxReminders + 1 {
		w.asksForItsOwn(fmt.Sprint("call", i))
		w.says(acpEnds(i + 1))
		if i < maxReminders {
			w.hears(fmt.Sprintf(`"id":%d`, i+2), "Use the gaterook MCP tools")
		}
	}
	if err := ends(t, turn); !errors.Is(err, ErrOwnTools) {
		t.Fatal(err)
	}
	w.hearsNoMore()
}

// The others were never seen to end a turn over this, and a draft has no tools to go on with.
func TestOnlyAConversationOfAntigravityGetsReminders(t *testing.T) {
	var log report
	req := log.request(rowsService)
	draft := req
	draft.Once = true
	for id, req := range map[string]Request{"cursor": req, "copilot": req, "antigravity": draft} {
		w, _, turn := acpTurn(t, id, req, log.emit)
		w.asksForItsOwn("own")
		w.says(acpEnds(1))
		if err := ends(t, turn); err != nil {
			t.Fatal(id, err)
		}
		w.hearsNoMore()
	}
}

// The signed CLI stops at its own command, and goes on with a tool of GateRook.
func TestSignedAntigravityGoesOnAfterADeclinedTool(t *testing.T) {
	own := geminiCall("run_command", fields{"CommandLine": "ls", "toolSummary": "List the files", "WaitMsBeforeAsync": 1000})
	service := geminiCall("mcp_gaterook_list_connections", fields{"toolSummary": "List the services"})
	stopped := regexp.MustCompile(`which stopped them: ([0-9a-f-]{36})`)
	run := func(t *testing.T, model func(body []byte, results int) fields) (*report, int32) {
		var log report
		var used atomic.Int32
		req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
			used.Add(1)
			return "rows", nil
		})
		req.Prompt = "Begin."
		if err := signedAntigravity(t, req, log.emit, func(body []byte) fields { return model(body, bytes.Count(body, []byte(`"functionResponse"`))) }); err != nil {
			t.Fatal(err)
		}
		return &log, used.Load()
	}
	t.Run("the agent", func(t *testing.T) {
		log, used := run(t, func(body []byte, results int) fields {
			switch {
			case results == 0:
				return own
			case results == 1 && bytes.Contains(body, []byte("which ended your turn")):
				return service
			}
			return fields{"text": "Done."}
		})
		if used != 1 || !slices.Equal(log.main, []string{"Done."}) {
			t.Fatalf("%d %q", used, log.main)
		}
	})
	t.Run("a subagent", func(t *testing.T) {
		log, used := run(t, func(body []byte, results int) fields {
			if !bytes.Contains(body, []byte("Begin.")) {
				// This is the subagent.
				return []fields{own, service, {"text": "Found the services."}}[min(results, 2)]
			}
			reminder := stopped.FindSubmatch(body)
			switch {
			case results == 0:
				return geminiCall("invoke_subagent", fields{"TypeName": "self", "Role": "Reader", "Prompt": "Look around."})
			case results == 1 && reminder != nil:
				return geminiCall("send_message", fields{"Recipient": string(reminder[1]), "Message": "Go on with the gaterook MCP tools."})
			}
			return fields{"text": "The agent speaks."}
		})
		if got := log.summary(); used != 1 || !strings.HasPrefix(got, "Reader: finished, ") || !strings.HasSuffix(got, `"Found the services."`) {
			t.Fatalf("%d %s %q", used, got, log.main)
		}
	})
}
