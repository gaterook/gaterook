package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// slowComputer answers a call only when the test does. An empty answer is a refusal.
type slowComputer struct {
	t      *testing.T
	asked  chan ComputerAction
	answer chan string
	ended  chan bool
}

func newSlowComputer(t *testing.T) slowComputer {
	return slowComputer{t, make(chan ComputerAction, 8), make(chan string), make(chan bool, 8)}
}

func (c slowComputer) use(ctx context.Context, a ComputerAction) (BrowserResult, error) {
	c.asked <- a
	select {
	case text := <-c.answer:
		if text == "" {
			return BrowserResult{}, errors.New("The developer declined this.")
		}
		return BrowserResult{Text: text}, nil
	case <-ctx.Done():
		c.ended <- true
		return BrowserResult{}, ctx.Err()
	}
}

func (c slowComputer) runs() ComputerAction {
	c.t.Helper()
	select {
	case a := <-c.asked:
		return a
	case <-time.After(5 * time.Second):
		c.t.Fatal("the call was not carried out")
		return ComputerAction{}
	}
}

func (c slowComputer) ends() {
	c.t.Helper()
	select {
	case <-c.ended:
	case <-time.After(5 * time.Second):
		c.t.Fatal("the call goes on")
	}
}

// asksToCall is how an app announces the call of a tool of GateRook and asks for permission.
func asksToCall(app, session string, id int, call, tool, args string) string {
	announced := fmt.Sprintf(`{"sessionUpdate":"tool_call","toolCallId":%q,"title":"gaterook: %s","kind":"other","status":"pending","rawInput":{"providerIdentifier":"gaterook","toolName":%q,"args":%s}}`, call, tool, tool, args)
	about := fields{"toolCallId": call, "kind": "other", "title": "gaterook-" + tool + ": " + tool,
		"content": []fields{{"type": "content", "content": fields{"type": "text", "text": "```json\n" + args + "\n```"}}}}
	if app == "antigravity" {
		input := strings.Replace(args, "{", `{"toolSummary":"Look at it",`, 1)
		announced = fmt.Sprintf(`{"sessionUpdate":"tool_call","toolCallId":%q,"name":"mcp_gaterook_%s","kind":"other","status":"pending","title":"Run mcp_gaterook_%s","rawInput":%s}`, call, tool, tool, input)
		about = fields{"toolCallId": call, "kind": "other", "title": "Run mcp_gaterook_" + tool, "name": "mcp_gaterook_" + tool, "rawInput": json.RawMessage(input)}
	}
	raw, _ := json.Marshal(fields{"jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": fields{"sessionId": session, "toolCall": about,
		"options": []fields{{"optionId": "always", "kind": "allow_always"}, {"optionId": "once", "kind": "allow_once"}}}})
	return acpUpdates(session, announced) + "\n" + string(raw)
}

func TestLongCallsRunBeforeTheirPermission(t *testing.T) {
	const apps, other = `{"action":"apps"}`, `{"action":"request","apps":["Notes"]}`
	// Cursor doesn't say who calls.
	for app, meta := range map[string]string{"antigravity": `{"antigravity.google/conversation_id":"main"}`, "cursor": `{}`} {
		t.Run(app, func(t *testing.T) {
			var log report
			var queries atomic.Int32
			computer := newSlowComputer(t)
			req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
				queries.Add(1)
				return "rows", nil
			})
			req.Computer = computer.use
			w, s, turn := acpTurn(t, app, req, log.emit)
			tools := newChannel(t, req)
			s.bridge = tools.b
			makes := func(args string, parts ...string) {
				t.Helper()
				got := tools.post("tools/call", fmt.Sprintf(`{"name":%q,"arguments":%s,"_meta":%s}`, ComputerTool, args, meta))
				for _, part := range parts {
					if !strings.Contains(got, part) {
						t.Fatalf("%s is missing in %s", part, got)
					}
				}
			}

			// The permission comes with the end of the call, and the call then has its result.
			w.says(asksToCall(app, "main", 1, "call_1", ComputerTool, apps))
			if a := computer.runs(); a.Action != "apps" {
				t.Fatalf("%+v", a)
			}
			w.hearsNoMore()
			computer.answer <- "Two windows"
			w.hears(`"id":1`, `"optionId":"once"`)
			makes(apps, "Two windows", `"isError":false`)

			// Each result is read once. The same call is a new one afterwards.
			go func() { computer.answer <- "Three windows" }()
			makes(apps, "Three windows")
			computer.runs()

			// The model has to read a refusal, so the call gets its permission all the same.
			w.says(asksToCall(app, "main", 2, "call_2", ComputerTool, apps))
			computer.runs()
			computer.answer <- ""
			w.hears(`"id":2`, `"optionId":"once"`)
			makes(apps, "The developer declined this.", `"isError":true`)

			// What the app has changed since is not carried out a second time.
			w.says(asksToCall(app, "main", 3, "call_3", ComputerTool, apps))
			computer.runs()
			computer.answer <- "Four windows"
			w.hears(`"id":3`, `"optionId":"once"`)
			makes(other, "with other arguments", `"isError":true`)

			// Any other tool gets its permission at once and runs when it is called.
			w.says(asksToCall(app, "main", 4, "call_4", "call_tool", `{"tool":"query"}`))
			w.hears(`"id":4`, `"optionId":"once"`)
			if queries.Load() != 0 {
				t.Fatal("it ran before the call")
			}
			tools.uses("query", `{}`)
			if len(computer.asked) != 0 || len(s.bridge.early) != 0 {
				t.Fatal("something else was carried out")
			}

			// The end of the turn ends what is still open.
			w.says(asksToCall(app, "main", 5, "call_5", ComputerTool, apps))
			computer.runs()
			w.says(acpEnd)
			computer.ends()
			if err := ends(t, turn); err != nil {
				t.Fatal(err)
			}
			w.hearsNoMore()
		})
	}
}

// Nobody needs the answer for a subagent that was stopped, and the question for it goes away.
func TestStoppedSubagentLeavesItsCall(t *testing.T) {
	main, child := conversation(1), conversation(2)
	for _, app := range []string{"antigravity", "cursor"} {
		t.Run(app, func(t *testing.T) {
			var log report
			computer := newSlowComputer(t)
			req := log.request(rowsService)
			req.Computer = computer.use
			b := &brain{t: t, profile: temp(t)}
			records, err := openRecords(b.profile, main, req.team)
			if err != nil {
				t.Fatal(err)
			}
			w, s, turn := acpTurn(t, app, req, log.emit)
			s.bridge = newChannel(t, req).b
			if app == "antigravity" {
				s.records = records
				w.says(acpUpdates("main", `{"sessionUpdate":"tool_call","toolCallId":"call_0","name":"invoke_subagent","status":"in_progress","rawInput":{"Role":"Read it"}}`))
				b.starts(main, child, "call_0", "Read it")
				w.says(asksToCall(app, "main", 1, child+":call_1", ComputerTool, `{"action":"apps"}`))
			} else {
				w.says(acpUpdates("main", fmt.Sprintf(`{"sessionUpdate":"subagent_spawned","subagentSessionId":%q,"name":"explore","task":"Read it","_meta":{"cursor":{"agentId":%q}}}`, child, child)),
					asksToCall(app, child, 1, "call_1", ComputerTool, `{"action":"apps"}`))
			}
			if a := computer.runs(); a.By != "Read it" {
				t.Fatalf("%+v", a)
			}
			w.hearsNoMore()
			if app == "antigravity" {
				b.write(main, "subagents", child, `{"state":"SUBAGENT_STATE_KILLED"}`)
				records.scan()
			} else {
				w.says(acpUpdates("main", fmt.Sprintf(`{"sessionUpdate":"subagent_state_update","subagentSessionId":%q,"state":"cancelled","_meta":{"cursor":{"agentId":%q}}}`, child, child)))
			}
			computer.ends()
			w.hears(`"id":1`, `"cancelled"`)
			w.says(acpEnd)
			if err := ends(t, turn); err != nil {
				t.Fatal(err)
			}
			if len(s.bridge.early) != 0 {
				t.Fatal("a result was kept")
			}
		})
	}
}

func TestArgumentsOfAPermission(t *testing.T) {
	fence := func(text string) string {
		raw, _ := json.Marshal(fields{"content": []fields{{"content": fields{"text": text}}}})
		return string(raw)
	}
	const number = "12345678901234567890"
	for _, c := range []struct{ app, call, want string }{
		{"antigravity", `{"name":"mcp_gaterook_t","rawInput":{"path":"a <b>","toolSummary":"S","toolAction":"A","explanation":"E","waitForPreviousTools":true}}`, `{"path":"a <b>"}`},
		{"antigravity", `{"name":"mcp_gaterook_t","rawInput":{"toolSummary":"S"}}`, `{}`},
		{"antigravity", `{"name":"call_mcp_tool","rawInput":{"ServerName":"gaterook","ToolName":"t","Arguments":{"explanation":"of the tool"}}}`, `{"explanation":"of the tool"}`},
		{"antigravity", `{"name":"call_mcp_tool","rawInput":{"ServerName":"gaterook","ToolName":"t"}}`, ``},
		{"antigravity", `{"name":"mcp_gaterook_t"}`, ``},
		{"antigravity", `{"name":"mcp_gaterook_t","rawInput":"text"}`, ``},
		{"cursor", fence("```json\n{\n  \"text\": \"```json\\n{}\\n```\",\n  \"n\": " + number + "\n}\n```"), "{\"text\":\"```json\\n{}\\n```\",\"n\":" + number + "}"},
		{"cursor", fence("```json\n{}\n```"), `{}`},
		{"cursor", fence("```json\n{\"text\": \"$file:/a.txt\"}\n```"), ``},
		{"cursor", fence("```json\n{\"text\": \"cut"), ``},
		{"cursor", `{"rawInput":{"path":"a"}}`, ``},
		{"cursor", `{"content":"{}"}`, ``},
		{"copilot", `{"rawInput":{"path":"a"}}`, ``},
	} {
		var call acpCall
		if err := json.Unmarshal([]byte(c.call), &call); err != nil {
			t.Fatal(err)
		}
		got := call.arguments(c.app)
		if (got == nil) != (c.want == "") || got != nil && argsKey(got) != argsKey([]byte(c.want)) || strings.Contains(c.want, number) && !strings.Contains(string(got), number) {
			t.Errorf("%s %s: %s", c.app, c.call, got)
		}
	}
	// What Antigravity adds has to be no argument of a tool.
	req := Request{Agent: "antigravity", Computer: newSlowComputer(t).use, Commands: func() bool { return true }, Trusted: func() []TrustedFolder { return nil }}
	for _, tool := range req.offered(1) {
		raw, _ := json.Marshal(tool)
		for _, name := range additions {
			if strings.Contains(string(raw), `"`+name+`"`) {
				t.Errorf("%s has an argument %s", tool["name"], name)
			}
		}
	}
}

func TestLongCallsSayThatTheyGoOn(t *testing.T) {
	usual := reportTime
	defer func() { reportTime = usual }()
	var log report
	computer := newSlowComputer(t)
	req := log.request(rowsService)
	req.Computer = computer.use
	b := newChannel(t, req).b
	const both, apps = "application/json, text/event-stream", `{"action":"apps"}`
	call := func(id int, accept, tool, args, meta string) *http.Response {
		t.Helper()
		ask, err := http.NewRequest("POST", b.endpoint(), strings.NewReader(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":%q,"arguments":%s,"_meta":%s}}`, id, tool, args, meta)))
		if err != nil {
			t.Fatal(err)
		}
		ask.Header.Set("Accept", accept)
		response, err := http.DefaultClient.Do(ask)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { response.Body.Close() })
		return response
	}

	// The first report arrives while the call still runs.
	reportTime = 5 * time.Millisecond
	response := call(10, both, ComputerTool, apps, `{"progressToken":"a1"}`)
	if kind := response.Header.Get("Content-Type"); kind != "text/event-stream" {
		t.Fatal(kind)
	}
	computer.runs()
	time.Sleep(20 * time.Millisecond)
	computer.answer <- "Two\nwindows"
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	events := strings.Split(strings.TrimSuffix(string(raw), "\n\n"), "\n\n")
	if len(events) < 3 {
		t.Fatalf("%s", raw)
	}
	for i, event := range events {
		want := fmt.Sprintf(`{"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":%d,"progressToken":"a1"}}`, i+1)
		if i == len(events)-1 {
			want = `{"id":10,"jsonrpc":"2.0","result":{"content":[{"text":"Two\nwindows","type":"text"}],"isError":false}}`
		}
		if event != "event: message\ndata: "+want {
			t.Fatalf("%d: %s", i, event)
		}
	}

	// An app that wants no reports or cannot read them gets one answer, and so does a quick call.
	for i, c := range []struct{ accept, meta string }{{both, `{}`}, {"application/json", `{"progressToken":1}`}, {both, `{"progressToken":1}`}} {
		if i == 2 {
			reportTime = time.Minute
		}
		go func() {
			time.Sleep(20 * time.Millisecond)
			computer.answer <- "Two windows"
		}()
		response := call(20+i, c.accept, ComputerTool, apps, c.meta)
		raw, _ := io.ReadAll(response.Body)
		if response.Header.Get("Content-Type") != "application/json" || !json.Valid(raw) || !strings.Contains(string(raw), "Two windows") {
			t.Errorf("%+v: %s", c, raw)
		}
	}
}

// longCall is how long a tool takes in the tests with the signed apps. After an update of an
// app, a time beyond its limit shows whether it still waits, such as GATEROOK_TEST_WAIT=6m.
var longCall = func() time.Duration {
	if d, err := time.ParseDuration(os.Getenv("GATEROOK_TEST_WAIT")); err == nil {
		return d
	}
	return 2 * time.Second
}()

// Cursor has no stand-in for its model.
func TestSignedAppsWaitForALongCall(t *testing.T) {
	usual := reportTime
	reportTime = min(reportTime, longCall/4)
	t.Cleanup(func() { reportTime = usual })
	apps := fields{"action": "apps"}
	cell := regexp.MustCompile(`cell ID (\w+)`)
	for app, message := range map[string]func(*testing.T, Request, func(Event), func(string)) error{
		"antigravity": func(t *testing.T, req Request, emit func(Event), hears func(string)) error {
			return signedAntigravity(t, req, emit, func(body []byte) fields {
				if i := bytes.LastIndex(body, []byte(`"functionResponse"`)); i >= 0 {
					hears(string(body[i:]))
					return fields{"text": "Done."}
				}
				return geminiCall("mcp_gaterook_"+ComputerTool, fields{"action": "apps", "toolSummary": "Look at the apps"})
			})
		},
		"claude": func(t *testing.T, req Request, emit func(Event), hears func(string)) error {
			_, turn := signedClaudeTurn(t, req.Profile, req, emit, func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if i := bytes.LastIndex(body, []byte(`"tool_result"`)); i >= 0 {
					hears(string(body[i:]))
				}
				r.Body = io.NopCloser(bytes.NewReader(body))
				claudeModelStub(w, r, fields{"type": "tool_use", "name": "mcp__gaterook__" + ComputerTool, "input": apps})
			})
			return <-turn
		},
		"codex": func(t *testing.T, req Request, emit func(Event), hears func(string)) error {
			return signedCodexTurn(t.Context(), t, req, emit, func(input string) fields {
				var items []struct{ Output json.RawMessage }
				json.Unmarshal([]byte(input), &items)
				last := ""
				for _, item := range items {
					if len(item.Output) > 0 {
						last = string(item.Output)
					}
				}
				// Its scripts go on in the background after half a minute, and the model waits for them.
				if running := cell.FindStringSubmatch(last); running != nil {
					return codexFunction("", "wait", fields{"cell_id": running[1], "yield_time_ms": 60000})
				}
				if last != "" {
					hears(last)
					return codexText("Done.")
				}
				return codexScript("look", `text(JSON.stringify(await tools.`+ComputerTool+`({action: "apps"})))`)
			})
		},
		"copilot": func(t *testing.T, req Request, emit func(Event), hears func(string)) error {
			return signedCopilot(t, req, emit, func(body []byte) fields {
				if i := bytes.LastIndex(body, []byte(`"role":"tool"`)); i >= 0 {
					hears(string(body[i:]))
				} else if bytes.Contains(body, []byte("gaterook-"+ComputerTool)) {
					return openAICall("gaterook-"+ComputerTool, apps)
				}
				return fields{"role": "assistant", "content": "Done."}
			})
		},
	} {
		t.Run(app, func(t *testing.T) {
			t.Parallel()
			var log report
			var calls atomic.Int32
			var heard atomic.Value
			heard.Store("")
			req := log.request(rowsService)
			req.Prompt, req.Profile = "MAIN", temp(t)
			req.Computer = func(ctx context.Context, _ ComputerAction) (BrowserResult, error) {
				calls.Add(1)
				select {
				case <-ctx.Done():
					return BrowserResult{}, ctx.Err()
				case <-time.After(longCall):
					return BrowserResult{Text: "Two windows"}, nil
				}
			}
			err := message(t, req, log.emit, func(text string) { heard.Store(text) })
			if text := heard.Load().(string); err != nil || calls.Load() != 1 || !strings.Contains(text, "Two windows") {
				t.Fatalf("%v, carried out %d times, the model heard %.400q", err, calls.Load(), text)
			}
		})
	}
}
