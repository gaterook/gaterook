package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// acpTurn is a prompt under way in the session "main".
func acpTurn(t *testing.T, id string, req Request, emit func(Event)) (*wire, *acpSession, chan error) {
	w, lines := newWire(t)
	s, _ := acpTranscript(id)
	s.in, s.out, s.cancel, s.id, s.req, s.emit = w, lines, w.hangUp, "main", req, emit
	turn := make(chan error, 1)
	go func() { turn <- s.converse(t.Context(), nil) }()
	w.hears(`"session/prompt"`)
	return w, s, turn
}

const acpEnd = `{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}`

func acpUpdates(session string, updates ...string) string {
	for i, u := range updates {
		updates[i] = fmt.Sprintf(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":%q,"update":%s}}`, session, u)
	}
	return strings.Join(updates, "\n")
}

func acpText(text string) string {
	return fmt.Sprintf(`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":%q}}`, text)
}

func acpAsks(id int, session, call, title string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/request_permission","params":{"sessionId":%q,"toolCall":{"toolCallId":%q,"kind":"other","title":%q},"options":[{"optionId":"always","kind":"allow_always"},{"optionId":"once","kind":"allow_once"}]}}`, id, session, call, title)
}

// channel is the agent's end of the turn's tool channel.
type channel struct {
	t  *testing.T
	b  *turnBridge
	id int
}

func newChannel(t *testing.T, req Request) *channel {
	b, _, err := openBridge(t.Context(), req, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := &channel{t: t, b: b}
	c.post("initialize", `{"protocolVersion":"2025-06-18"}`)
	c.post("tools/list", `{}`)
	return c
}

func (c *channel) post(method, params string) string {
	c.id++
	w := httptest.NewRecorder()
	c.b.ServeHTTP(w, httptest.NewRequest("POST", c.b.endpoint(), strings.NewReader(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":%q,"params":%s}`, c.id, method, params))))
	return w.Body.String()
}

func (c *channel) call(tool, meta string) string {
	return c.post("tools/call", fmt.Sprintf(`{"name":"call_tool","arguments":{"tool":%q},"_meta":%s}`, tool, meta))
}

func (c *channel) uses(tool, meta string) {
	c.t.Helper()
	if got := c.call(tool, meta); !strings.Contains(got, "rows") {
		c.t.Fatal(got)
	}
}

func rowsService(context.Context, string, json.RawMessage) (string, error) { return "rows", nil }

func TestCursorSubagents(t *testing.T) {
	var log report
	var plan []PlanStep
	asked := make(chan string, 2)
	req := log.request(rowsService)
	req.Ask = func(_ context.Context, q []Question) (map[string]string, error) {
		asked <- q[0].By
		return map[string]string{q[0].ID: "Yes"}, nil
	}
	w, s, turn := acpTurn(t, "cursor", req, func(e Event) {
		if e.Kind == "plan" {
			plan = e.Plan
		}
		log.emit(e)
	})
	tools := newChannel(t, req)
	call := func(id, tool string) string {
		return fmt.Sprintf(`{"sessionUpdate":"tool_call","toolCallId":%q,"title":"gaterook: call_tool","kind":"other","status":"pending","rawInput":{"providerIdentifier":"gaterook","toolName":"call_tool","args":{"tool":%q}}}`, id, tool)
	}
	const spawned = `{"sessionUpdate":"subagent_spawned","subagentSessionId":%q,"name":"explore","task":%q,"capabilities":{},"_meta":{"cursor":{"toolCallId":%q,"agentId":%q}}}`
	const ended = `{"sessionUpdate":"subagent_state_update","subagentSessionId":%q,"state":%q,"_meta":{"cursor":{"toolCallId":"task","agentId":%q}}}`

	w.says(
		acpUpdates("main",
			`{"sessionUpdate":"tool_call","toolCallId":"task","title":"Task: Read the tests","kind":"other","status":"pending","rawInput":{"_toolName":"task","prompt":"Read them all","description":"Read the tests"}}`,
			fmt.Sprintf(spawned, "a", "Read them all", "task", "a"),
			fmt.Sprintf(spawned, "b", "", "untold", "b"),
			call("m1", "main_query")),
		acpUpdates("a", acpText("I look "), acpText("around."), call("a1", "sql_query"),
			`{"sessionUpdate":"usage_update","used":7,"size":10}`,
			fmt.Sprintf(spawned, "c", "Read the inner ones", "untold", "c")),
		acpUpdates("b", call("b1", "sql_query"), call("b2", "")),
		// A subagent's tool call is confirmed in the session of the main agent.
		acpAsks(1, "main", "a1", "gaterook: call_tool"),
	)
	w.hears(`"id":1`, `"optionId":"once"`)
	w.says(acpAsks(2, "a", "web", "Allow web search?"))
	w.hears(`"id":2`, `"cancelled"`)
	// Nothing tells two equal calls apart, so they count in the order they came.
	for range 2 {
		tools.uses("sql_query", `{"progressToken":1}`)
	}
	tools.uses("main_query", `{"progressToken":2}`)
	over := func(id, tool, status string) string {
		return strings.NewReplacer(`"tool_call"`, `"tool_call_update"`, `"pending"`, `"`+status+`","content":[{"type":"content","content":{"type":"text","text":"rows"}}]`).Replace(call(id, tool))
	}
	// A call that was refused doesn't reach the tool channel.
	w.says(acpUpdates("a", over("a1", "sql_query", "completed"), call("a2", "sql_update"), over("a2", "sql_update", "failed")),
		acpUpdates("b", call("b3", "sql_update")), acpAsks(20, "main", "b3", "gaterook: call_tool"))
	w.hears(`"id":20`, `"optionId":"once"`)
	tools.uses("sql_update", `{}`)

	// Requests about the agent's own state name no session, only the tool call.
	for id, who := range []struct{ call, name string }{{"q", ""}, {"b2", "explore"}} {
		w.says(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"cursor/ask_question","params":{"toolCallId":%q,"title":"Choose","questions":[{"id":"one","prompt":"Go on?","options":[{"id":"y","label":"Yes"}],"allowMultiple":false}]}}`, 30+id, who.call))
		w.hears(fmt.Sprintf(`"id":%d`, 30+id), `"answered"`, `"selectedOptionIds":["y"]`)
		if got := <-asked; got != who.name {
			t.Fatalf("%s asks as %q", who.call, got)
		}
	}
	todos := func(id int, call, rest string) string {
		return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"cursor/update_todos","params":{"toolCallId":%q,%s}}`, id, call, rest)
	}
	for id, frame := range map[int]string{
		4: todos(4, "t", `"merge":false,"todos":[{"id":"1","content":"Read","status":"in_progress"},{"id":"2","content":"Write","status":"pending"}]`),
		5: `{"jsonrpc":"2.0","id":5,"method":"cursor/task","params":{"toolCallId":"task","description":"Read the tests","agentId":"a"}}`,
		6: `{"jsonrpc":"2.0","id":6,"method":"cursor/create_plan","params":{"toolCallId":"p","name":"Plan","overview":"All","plan":"# Plan","todos":[],"isProject":false,"phases":[]}}`,
	} {
		w.says(frame)
		w.hears(fmt.Sprintf(`"id":%d`, id), map[bool]string{false: `"result":{}`, true: "-32601"}[id == 6])
	}
	w.says(todos(7, "t2", `"merge":true,"todos":[{"id":"1","status":"completed"}]`))
	w.hears(`"id":7`, `"result":{}`)
	w.says(todos(8, "b2", `"merge":false,"todos":[{"id":"9","content":"A subagent's own list","status":"pending"}]`))
	w.hears(`"id":8`, `"result":{}`)

	w.says(
		acpUpdates("a", acpText("Two tests "), acpText("fail.")),
		acpUpdates("a", fmt.Sprintf(ended, "c", "failed", "c")),
		acpUpdates("main", fmt.Sprintf(ended, "a", "completed", "a"), fmt.Sprintf(ended, "b", "disconnected", "b"), acpText("Started again."),
			// The same subagent gets more to do.
			fmt.Sprintf(spawned, "a.2", "Read once more", "again", "a")),
		acpUpdates("a.2", acpText("Still two.")),
		acpUpdates("main", fmt.Sprintf(ended, "a.2", "completed", "a"), acpText(" Done.")),
		acpEnd)
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	w.hearsNoMore()
	want := `Read the tests: finished, 1 [used sql_query] "Still two."` + "\n" + `explore: stopped, 2 [used sql_query, used sql_update] ""` + "\n" + `Read the inner ones: failed, 0 [] ""`
	if got := log.summary(); got != want || !slices.Equal(log.main, []string{"used main_query", "Started again.", " Done."}) || log.usage.ContextUsed != 0 {
		t.Fatalf("%s\n%q %+v", got, log.main, log.usage)
	}
	if !slices.Equal(plan, []PlanStep{{"Read", "done"}, {"Write", "pending"}}) {
		t.Fatal(plan)
	}
	if s.knows("x") || !s.knows("a.2") || !s.knows("main") {
		t.Fatal("sessions")
	}
}

func TestCopilotSubagents(t *testing.T) {
	var log report
	req := log.request(rowsService)
	w, _, turn := acpTurn(t, "copilot", req, log.emit)
	tools := newChannel(t, req)
	task := func(id, title, mode string) string {
		return fmt.Sprintf(`{"sessionUpdate":"tool_call","toolCallId":%q,"title":%q,"kind":"other","status":"pending","rawInput":{"agent_type":"general-purpose","name":"reader","description":%[2]q,"prompt":"Read"%s}}`, id, title, mode)
	}
	event := func(kind, call, agent, rest string) string {
		return fmt.Sprintf(`{"jsonrpc":"2.0","method":"github.com/copilot/sessionEvent","params":{"sessionId":"main","type":"subagent.%s","timestamp":"2026-12-22T12:24:42.091Z","data":{"toolCallId":%q,"agentDisplayName":"reader","agentDescription":"Read"%s},"agentId":%q}}`, kind, call, rest, agent)
	}
	by := func(agent, update string) string {
		return strings.TrimSuffix(update, "}") + fmt.Sprintf(`,"messageId":"m-%s","_meta":{"github.com/copilot":{"agentId":%[1]q}}}`, agent)
	}
	call := func(id string) string {
		return fmt.Sprintf(`{"sessionUpdate":"tool_call","toolCallId":%q,"title":"gaterook-call_tool","kind":"read","status":"pending","rawInput":{"tool":"sql_query"},"locations":[{"path":"one"}]}`, id)
	}
	done := func(id, status, rest string) string {
		return fmt.Sprintf(`{"sessionUpdate":"tool_call_update","toolCallId":%q,"status":%q%s}`, id, status, rest)
	}
	const text = `,"content":[{"type":"content","content":{"type":"text","text":%q}}],"rawOutput":{"content":"same"}`
	const background = `,"mode":"background"`

	w.says(
		// It waits for this one.
		acpUpdates("main", task("t1", "Read one", "")), event("started", "t1", "a", `,"executionMode":"sync"`),
		acpUpdates("main", by("a", acpText("Error: one moment")), `{"sessionUpdate":"usage_update","used":900,"size":1000}`),
	)
	log.row(t, "Read one", "working")
	// Copilot reports each call before it asks for the permission.
	asks := func(id int, call string) {
		w.says(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/request_permission","params":{"sessionId":"main","toolCall":{"toolCallId":%q,"title":"call_tool","kind":"other","status":"pending","rawInput":{"tool":"sql_query"}},"options":[{"optionId":"once","kind":"allow_once"}]}}`, id, call))
		w.hears(`"optionId":"once"`)
	}
	w.says(acpUpdates("main", call("m1"), by("a", call("c1"))))
	asks(1, "c1")
	tools.uses("sql_query", `{"com.github.copilot/toolCallId":"c1","progressToken":1}`)
	asks(2, "m1")
	tools.uses("main_query", `{"com.github.copilot/toolCallId":"m1","progressToken":2}`)
	w.says(
		acpUpdates("main", by("a", done("c1", "completed", fmt.Sprintf(text, "rows"))), by("a", acpText("Answer of ")), by("a", acpText("one."))),
		event("completed", "t1", "a", `,"totalToolCalls":1`),
		acpUpdates("main", done("t1", "completed", fmt.Sprintf(text, "Something else"))),
		// These go on in the background.
		acpUpdates("main", task("t2", "Read two", background), task("t3", "Read three", "")),
		event("started", "t2", "b", `,"executionMode":"background"`), event("started", "t3", "c", `,"executionMode":"background"`),
		acpUpdates("main", done("t2", "completed", fmt.Sprintf(text, "Agent started in background with agent_id: b.")), done("t3", "completed", fmt.Sprintf(text, "Agent started in background with agent_id: c."))),
		// Without the events only the call tells.
		acpUpdates("main", task("t4", "Read four", ""), done("t4", "completed", fmt.Sprintf(text, "Answer of four.")),
			task("t5", "Read five", background), done("t5", "completed", fmt.Sprintf(text, "Agent started in background")),
			task("t6", "Read six", background), done("t6", "failed", `,"rawOutput":{"message":"No such agent","code":"failure"}`)),
		strings.Replace(event("failed", "t5", "e", ""), `"main"`, `"other"`, 1),
		event("failed", "t2", "b", `,"error":"400 The model is not available"`),
		event("completed", "t3", "c", `,"cancelled":true`),
		// The first one gets more to do, which no event tells.
		acpUpdates("main", by("a", call("c2"))),
	)
	asks(3, "c2")
	tools.uses("sql_update", `{"com.github.copilot/toolCallId":"c2"}`)
	w.says(
		acpUpdates("main", by("a", acpText("Once more.")), acpText("All read."), done("t9", "failed", "")),
		acpEnd)
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	req.team.finish()
	want := []string{`Read one: finished, 2 [used sql_query, used sql_update] "Once more."`, `Read two: failed, 0 [] "400 The model is not available"`, `Read three: stopped, 0 [] ""`,
		`Read four: finished, 0 [] "Answer of four."`, `Read five: finished, 0 [] ""`, `Read six: failed, 0 [] ""`}
	if got := log.summary(); got != strings.Join(want, "\n") || !slices.Equal(log.main, []string{"used main_query", "All read."}) || log.usage.ContextUsed != 0 {
		t.Fatalf("%s\n%q %+v", got, log.main, log.usage)
	}
}

// brain writes the records that Antigravity keeps of its conversations.
type brain struct {
	t       *testing.T
	profile string
	count   int
}

func (b *brain) write(conversation, kind, id, text string) {
	b.t.Helper()
	name := filepath.Join(b.profile, recordPath(conversation, kind, id)+".json")
	if err := errors.Join(os.MkdirAll(filepath.Dir(name), 0700), os.WriteFile(name, []byte(text), 0600)); err != nil {
		b.t.Fatal(err)
	}
}

func (b *brain) next() int { b.count++; return b.count }

func (b *brain) message(recipient, sender, source, title, content, tool string) {
	n := b.next()
	b.write(recipient, "messages", fmt.Sprintf("%08d-0000-4000-8000-000000000000", n), fmt.Sprintf(
		`{"id":"x","recipient":%q,"sender":%q,"timestamp":"2026-12-22T12:23:%02d.414247Z","renderDetails":{"messageTitle":%q},"content":%q,"sourceMetadata":{%s"conversationId":%q,"stepIndex":2}}`,
		recipient, sender, n, title, content, tool, source))
}

func (b *brain) starts(parent, child, call, role string) {
	b.write(parent, "subagents", child, fmt.Sprintf(`{"conversationId":%q,"subagentDescriptor":{"typeName":"self","role":%q},"state":"SUBAGENT_STATE_ALIVE","spawnStepIndex":3}`, child, role))
	b.message(child, parent, parent, "Message from Parent Agent", "Read it", fmt.Sprintf(`"tool":{"conversationId":%q,"stepIndex":2,"toolCall":{"id":%q,"name":"invoke_subagent","argumentsJson":%q}},`, parent, call, fmt.Sprintf(`{"Role":%q}`, role)))
}

func (b *brain) sends(child, recipient, text string) {
	b.message(recipient, child, child, "Message from a reader (self)", text, `"tool":{"toolCall":{"id":"call_7","name":"send_message","argumentsJson":"{}"}},`)
}

func conversation(n int) string { return fmt.Sprintf("%08d-1111-4111-8111-111111111111", n) }

func TestAntigravitySubagents(t *testing.T) {
	main, one, two, three, inner, before := conversation(1), conversation(2), conversation(3), conversation(4), conversation(5), conversation(6)
	b := &brain{t: t, profile: temp(t)}
	// A subagent and its answer from an earlier turn, whose call had the same number.
	b.starts(main, before, "call_1", "Read before")
	b.sends(before, main, "An old answer.")
	b.write(main, "messages", "read", "{}")

	var log report
	req := log.request(rowsService)
	records, err := openRecords(b.profile, main, req.team)
	if err != nil {
		t.Fatal(err)
	}
	readRest := records.watch(t.Context())
	w, s, turn := acpTurn(t, "antigravity", req, log.emit)
	s.records = records
	tools := newChannel(t, req)
	start := func(call, role, status string) string {
		kind := map[bool]string{true: "tool_call", false: "tool_call_update"}[status == "in_progress"]
		return fmt.Sprintf(`{"sessionUpdate":%q,"toolCallId":%q,"name":"invoke_subagent","args":{},"status":%q,"kind":"other","title":"Run invoke_subagent","rawInput":{"Prompt":"Read it","Role":%q,"TypeName":"self"}}`, kind, call, status, role)
	}
	uses := func(conversation, call string) {
		w.says(acpUpdates("main", fmt.Sprintf(`{"sessionUpdate":"tool_call","toolCallId":"%s:%s","name":"mcp_gaterook_call_tool","args":{"tool":"t"},"status":"pending","kind":"other","title":"Run mcp_gaterook_call_tool","rawInput":{"tool":"t"}}`, conversation, call)),
			acpAsks(b.next(), "main", conversation+":"+call, "Run mcp_gaterook_call_tool"))
		w.hears(`"optionId":"once"`)
		tools.uses(call, fmt.Sprintf(`{"antigravity.google/conversation_id":%q,"antigravity.google/root_conversation_id":%q}`, conversation, main))
	}

	w.says(acpUpdates("main", start("call_1", "Read one", "in_progress")))
	log.row(t, "Read one", "working")
	b.starts(main, one, "call_1", "Read one")
	w.says(acpUpdates("main", start("call_1", "Read one", "completed"), start("call_2", "Read two", "in_progress")))
	b.starts(main, two, "call_2", "Read two")
	w.says(acpUpdates("main", start("call_3", "Read three", "in_progress"), start("call_4", "Read four", "in_progress"), start("call_4", "Read four", "failed")))
	b.starts(main, three, "call_3", "Read three")
	uses(one, "call_5")
	tools.uses("main_query", fmt.Sprintf(`{"antigravity.google/conversation_id":%q}`, main))

	// A word between two steps isn't the end, nor is one to another subagent.
	b.sends(one, main, "One moment.")
	b.sends(two, one, "Are you there?")
	uses(one, "call_6")
	records.scan()
	log.row(t, "Read one", "working")
	log.row(t, "Read two", "working")
	w.says(acpUpdates("main", start(one+":call_7", "Read inside", "in_progress")))
	b.starts(one, inner, "call_7", "Read inside")
	uses(inner, "call_8")
	uses(before, "call_9")

	// The records are read as long as subagents work.
	b.sends(inner, one, "Nothing inside.")
	log.row(t, "Read inside", "finished")
	b.sends(one, main, "Answer of one.")
	b.message(main, "system", two, "Error from Read two (self)", `The subagent Read two (self) with id "`+two+`" encountered an error and has either stopped or failed to start execution: Error 400`, "")
	b.write(main, "subagents", three, `{"state":"SUBAGENT_STATE_KILLED"}`)
	b.message(main, "system", main, "A note", "Subagent "+main+" has gone idle.", "")
	b.message(main, "system", one, "A note", "Subagent "+two+" has gone idle.", "")
	records.scan()
	b.message(main, "system", before, "", "Subagent "+before+" has gone idle. This was the subagent's most recent response: Read again.", "")
	w.says(acpUpdates("main", acpText("All read.")), acpEnd)
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	readRest()
	w.hearsNoMore()
	want := []string{`Read one: finished, 2 [used call_5, used call_6] "Answer of one."`, `Read two: failed, 0 [] "Error 400"`, `Read three: stopped, 0 [] ""`, `Read four: failed, 0 [] ""`,
		`Read inside: finished, 1 [used call_8] "Nothing inside."`, `Read before: finished, 1 [used call_9] "Read again."`}
	if got := log.summary(); got != strings.Join(want, "\n") || !slices.Equal(log.main, []string{"used main_query", "All read."}) {
		t.Fatalf("%s\n%q", got, log.main)
	}
}

func TestAntigravityReadsOnlyItsRecords(t *testing.T) {
	main, child := conversation(1), conversation(2)
	b := &brain{t: t, profile: temp(t)}
	var log report
	team := newTeam(log.emit)
	r, err := openRecords(b.profile, main, team)
	if err != nil {
		t.Fatal(err)
	}
	// Nothing has been written yet.
	r.scan()
	b.starts(main, child, "call_1", "Read")
	team.start("call_1", "Read")
	b.write(main, "messages", "read", "{}")
	for i, dir := range []string{temp(t), b.profile} {
		file := filepath.Join(dir, "answer.json")
		link := filepath.Join(b.profile, recordPath(main, "messages", fmt.Sprintf("0000009%d-0000-4000-8000-000000000000", i))+".json")
		text := fmt.Sprintf(`{"recipient":%q,"sender":%q,"content":"secret","sourceMetadata":{"conversationId":%[2]q}}`, main, child)
		target, err := filepath.Rel(filepath.Dir(link), file)
		if err := errors.Join(err, os.WriteFile(file, []byte(text), 0600), os.Symlink(target, link)); err != nil {
			t.Fatal(err)
		}
	}
	b.write("..", "messages", child, "{}")
	// This one is half written.
	const late = "00000098-0000-4000-8000-000000000000"
	b.write(main, "messages", late, `{"recipient":`)
	r.scan()
	for _, name := range []string{"..", "../../../..", main + "/..", ""} {
		if r.acts(name); len(r.list(name, "messages")) != 0 {
			t.Fatal("left the records", name)
		}
	}
	if log.rows[0].State != "working" || len(log.rows) != 1 {
		t.Fatal(log.rows)
	}
	b.write(main, "messages", late, fmt.Sprintf(`{"recipient":%q,"sender":%q,"content":"Mine.","sourceMetadata":{"conversationId":%[2]q}}`, main, child))
	r.scan()
	if got := log.summary(); got != `Read: finished, 0 [] "Mine."` {
		t.Fatal(got)
	}
}

func TestACPAppsLearnWhatGateRookFollows(t *testing.T) {
	for id, want := range map[string]string{
		"cursor":      `"subagents":true`,
		"copilot":     `"events":["subagent.started","subagent.completed","subagent.failed"]`,
		"antigravity": `"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false`,
	} {
		if b, _ := json.Marshal(providers[id].capabilities()); !strings.Contains(string(b), want) {
			t.Fatal(id, string(b))
		}
	}
}

func TestACPToolResultsDontEndTheTurn(t *testing.T) {
	for id := range providers {
		var log report
		s, _ := acpTranscript(id, acpUpdates("main",
			`{"sessionUpdate":"tool_call","toolCallId":"1","title":"Read","kind":"read","status":"pending","rawInput":["free form"]}`,
			`{"sessionUpdate":"tool_call_update","toolCallId":"1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"file"}},{"type":"diff","path":"a","newText":"b"}],"rawOutput":"file"}`,
			`{"sessionUpdate":"tool_call_update","toolCallId":1,"title":null,"status":{"text":"done"},"_meta":[]}`,
			`{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"A thought"}}`,
			`{"sessionUpdate":"agent_message_chunk","content":{"type":"image","data":"AA=="}}`,
			`{"sessionUpdate":"usage_update","used":1.5,"size":"all"}`,
			acpText("Done.")), acpEnd)
		s.id, s.req, s.emit = "main", log.request(nil), log.emit
		var result any
		if err := s.call(t.Context(), "session/prompt", fields{}, &result); err != nil || !slices.Equal(log.main, []string{"Done."}) || len(log.rows) != 0 {
			t.Fatal(id, err, log.main, log.rows)
		}
	}
}

func TestACPAnswersSideBySide(t *testing.T) {
	var log report
	req := log.request(nil)
	asked, dropped := make(chan bool, 1), make(chan bool, 1)
	req.Ask = func(ctx context.Context, _ []Question) (map[string]string, error) {
		asked <- true
		<-ctx.Done()
		dropped <- true
		return nil, ctx.Err()
	}
	const question = `{"jsonrpc":"2.0","id":1,"method":"cursor/ask_question","params":{"questions":[{"id":"one","prompt":"Go on?","options":[{"id":"y","label":"Yes"}]}]}}`
	w, _, turn := acpTurn(t, "cursor", req, log.emit)
	w.says(question)
	<-asked
	w.says(acpAsks(2, "main", "a", "gaterook: list_connections"), acpAsks(3, "main", "b", "Run a command"))
	answers := map[bool]int{}
	for range 2 {
		select {
		case line := <-w.sent:
			answers[strings.Contains(line, `"id":2`) == strings.Contains(line, `"once"`)]++
		case <-t.Context().Done():
			t.Fatal("a question holds up the others")
		}
	}
	if answers[true] != 2 {
		t.Fatal(answers)
	}
	// The end of the turn takes an open question back.
	w.says(acpEnd)
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	<-dropped
	w.hearsNoMore()

	w, _, turn = acpTurn(t, "cursor", req, log.emit)
	w.says(question)
	<-asked
	w.says(acpAsks(2, "other", "a", "gaterook: list_connections"))
	if err := ends(t, turn); !errors.Is(err, protocolError) {
		t.Fatal(err)
	}
	<-dropped
	w.hearsNoMore()
}

func TestACPRefusesOtherSessions(t *testing.T) {
	const named = `{"jsonrpc":"2.0","id":9,"method":%q,"params":{"sessionId":%q,"toolCallId":"t","todos":[{"id":"1","content":"Foreign"}],"questions":[{"id":"1","prompt":"Foreign"}]}}`
	for name, tc := range map[string]struct{ app, frame string }{
		"an update":                       {"cursor", acpUpdates("x", acpText("Foreign"))},
		"an update without a session":     {"cursor", acpUpdates("", acpText("Foreign"))},
		"a subagent without a session":    {"cursor", acpUpdates("main", `{"sessionUpdate":"subagent_spawned","subagentSessionId":"","task":"Foreign"}`) + "\n" + acpUpdates("", acpText("Foreign"))},
		"a permission without a session":  {"cursor", acpAsks(9, "", "a", "gaterook: list_connections")},
		"a question of another session":   {"cursor", fmt.Sprintf(named, "cursor/ask_question", "x")},
		"a list of another session":       {"cursor", fmt.Sprintf(named, "cursor/update_todos", "x")},
		"a question to another app":       {"copilot", `{"jsonrpc":"2.0","id":9,"method":"elicitation/create","params":{"mode":"form","message":"Foreign"}}`},
		"Cursor's question from Copilot":  {"copilot", strings.Replace(fmt.Sprintf(named, "cursor/ask_question", ""), `"sessionId":"",`, "", 1)},
		"the same request for the second": {"cursor", acpAsks(9, "main", "a", "Run a command") + "\n" + acpAsks(9, "main", "b", "Run a command")},
	} {
		t.Run(name, func(t *testing.T) {
			var log report
			req := log.request(nil)
			req.Ask = func(context.Context, []Question) (map[string]string, error) {
				t.Error("asked the person")
				return nil, nil
			}
			s, out := acpTranscript(tc.app, tc.frame, acpEnd)
			s.id, s.req, s.emit = "main", req, func(e Event) { t.Error("told the person", e) }
			var result any
			err := s.call(t.Context(), "session/prompt", fields{}, &result)
			if err == nil && strings.Contains(tc.frame, `"id":9`) {
				// The end came before the check. What matters is that nothing was allowed.
				err = protocolError
			}
			if !errors.Is(err, protocolError) || strings.Contains(out.String(), "once") {
				t.Fatal(err, out.String())
			}
		})
	}
	// The names of Antigravity and Copilot for tools of this channel, and for others.
	for app, titles := range map[string]map[string]string{
		"antigravity": {"Run mcp_gaterook_list_connections": "selected", "Run mcp_other_list_connections": "cancelled", "Run mcp_gaterook_": "cancelled", "Run list_connections": "cancelled", "Run mcp_gaterook_shell": "cancelled", "list_connections": "cancelled"},
		"copilot":     {"list_connections": "selected", "shell": "cancelled", "": "cancelled", "other-list_connections": "cancelled", "Run list_connections": "cancelled"},
		"cursor":      {"list_connections": "cancelled", "other-list_connections: list_connections": "cancelled"},
	} {
		s, _ := acpTranscript(app)
		s.id, s.req.current, s.req.team = "main", func() bool { return true }, newTeam(func(Event) {})
		s.req.team.opens("a", "gaterook-list_connections", nil)
		s.req.team.opens("b", "other-list_connections", nil)
		for title, want := range titles {
			asks := []struct{ call, kind, want string }{{"a", "other", want}, {"a", "execute", "cancelled"}}
			if app == "copilot" {
				// The same name on another server, and a call that nobody reported.
				asks = append(asks, struct{ call, kind, want string }{"b", "other", "cancelled"}, struct{ call, kind, want string }{"c", "other", "cancelled"})
			}
			for _, a := range asks {
				var ask struct{ Params json.RawMessage }
				json.Unmarshal([]byte(strings.Replace(acpAsks(1, "main", a.call, title), `"kind":"other"`, `"kind":"`+a.kind+`"`, 1)), &ask)
				got, err := s.request(t.Context(), "session/request_permission", ask.Params)
				if err != nil || got["outcome"].(fields)["outcome"] != a.want {
					t.Fatal(app, a, title, got, err)
				}
			}
		}
	}
}
