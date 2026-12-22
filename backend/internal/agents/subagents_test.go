package agents

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// wire is the agent's end of a session. A test says what the agent sends and
// hears what GateRook writes.
type wire struct {
	t    *testing.T
	out  *io.PipeWriter
	sent chan string
}

func newWire(t *testing.T) (*wire, *bufio.Scanner) {
	in, out := io.Pipe()
	t.Cleanup(func() { in.Close() })
	return &wire{t, out, make(chan string, 64)}, bufio.NewScanner(in)
}

func (w *wire) Write(line []byte) (int, error) {
	w.sent <- string(line)
	return len(line), nil
}
func (w *wire) Close() error { return nil }
func (w *wire) hangUp()      { w.out.Close() }

func (w *wire) says(frames ...string) {
	w.t.Helper()
	for _, frame := range frames {
		if _, err := io.WriteString(w.out, frame+"\n"); err != nil {
			w.t.Fatal("the session has ended before", frame)
		}
	}
}

func (w *wire) hears(parts ...string) {
	w.t.Helper()
	select {
	case line := <-w.sent:
		for _, part := range parts {
			if !strings.Contains(line, part) {
				w.t.Fatalf("%s is missing in %s", part, line)
			}
		}
	case <-time.After(5 * time.Second):
		w.t.Fatal("nothing was sent", parts)
	}
}

func (w *wire) hearsNoMore() {
	w.t.Helper()
	select {
	case line := <-w.sent:
		w.t.Fatal("unexpected", line)
	default:
	}
}

// report keeps what a turn tells: the latest state of each subagent, the texts
// and steps of the main agent, and the last count of tokens.
type report struct {
	mu    sync.Mutex
	rows  []Subagent
	main  []string
	usage Event
}

func (r *report) emit(e Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch {
	case e.Subagent != nil:
		if i := slices.IndexFunc(r.rows, func(s Subagent) bool { return s.ID == e.Subagent.ID }); i >= 0 {
			r.rows[i] = *e.Subagent
		} else {
			r.rows = append(r.rows, *e.Subagent)
		}
	case e.Step != nil:
		r.main = append(r.main, e.Step.Kind+" "+e.Step.Name)
	case e.Kind == "usage":
		r.usage = e
	case e.Text != "":
		r.main = append(r.main, e.Text)
	}
}

func (r *report) request(call serviceCall) Request {
	return Request{Prompt: "Go", Services: call, current: func() bool { return true }, team: newTeam(r.emit),
		did: func(s Step) { r.emit(Event{Kind: "step", Step: &s}) }}
}

// row waits until a subagent is in the given state.
func (r *report) row(t *testing.T, title, state string) Subagent {
	t.Helper()
	for range 5000 {
		r.mu.Lock()
		i := slices.IndexFunc(r.rows, func(s Subagent) bool { return s.Title == title && s.State == state })
		if i >= 0 {
			defer r.mu.Unlock()
			return r.rows[i]
		}
		r.mu.Unlock()
		time.Sleep(time.Millisecond)
	}
	t.Fatal("no such subagent", title, state)
	return Subagent{}
}

// summary is one line for each subagent, in the order they started.
func (r *report) summary() string {
	var lines []string
	for _, s := range r.rows {
		steps := make([]string, len(s.Steps))
		for i, step := range s.Steps {
			steps[i] = step.Kind + " " + step.Name
		}
		if s.Started.IsZero() || s.Ended.IsZero() != (s.State == "working") {
			lines = append(lines, "wrong times")
		}
		lines = append(lines, fmt.Sprintf("%s: %s, %d [%s] %q", s.Title, s.State, s.Count, strings.Join(steps, ", "), s.Answer))
	}
	return strings.Join(lines, "\n")
}

type serviceCall func(context.Context, string, json.RawMessage) (string, error)

func (call serviceCall) Call(ctx context.Context, name string, args json.RawMessage) (string, error) {
	return call(ctx, name, args)
}

func ends(t *testing.T, turn chan error) error {
	t.Helper()
	select {
	case err := <-turn:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("the turn goes on")
		return nil
	}
}

const (
	codexStarted = `{"method":"item/started","params":{"threadId":%q,"turnId":"m","item":{"type":"subAgentActivity","id":"i","kind":"started","agentThreadId":%q,"agentPath":%q}}}`
	codexTurn    = `{"method":"turn/started","params":{"threadId":%q,"turn":{"id":%q,"rootTurnId":%q}}}`
	codexEnded   = `{"method":"turn/completed","params":{"threadId":%q,"turn":{"id":%q,"status":%q}}}`
	codexCall    = `{"id":%d,"method":"item/tool/call","params":{"threadId":%q,"turnId":%q,"callId":%q,"tool":"call_tool","arguments":{"tool":%q}}}`
	codexAnswer  = `{"method":"item/completed","params":{"threadId":%q,"turnId":%q,"item":{"type":"agentMessage","id":"text","text":%q}}}`
	codexUsage   = `{"method":"thread/tokenUsage/updated","params":{"threadId":%q,"turnId":%q,"tokenUsage":{"total":{"totalTokens":%d,"inputTokens":%[3]d},"last":{"totalTokens":%d,"inputTokens":%[4]d},"modelContextWindow":1000}}}`
)

func TestCodexSubagentsWorkSideBySide(t *testing.T) {
	w, lines := newWire(t)
	s := &session{in: w, out: lines, cancel: w.hangUp}
	var log report
	arrived, release, dropped := make(chan bool, 4), make(chan bool), make(chan bool, 4)
	asked := make(chan Question, 1)
	req := log.request(func(ctx context.Context, _ string, _ json.RawMessage) (string, error) {
		arrived <- true
		select {
		case <-release:
			return "rows", nil
		case <-ctx.Done():
			dropped <- true
			return "", ctx.Err()
		}
	})
	req.Ask = func(_ context.Context, questions []Question) (map[string]string, error) {
		asked <- questions[0]
		return map[string]string{"q": "Yes"}, nil
	}
	turn := make(chan error, 1)
	go func() { turn <- s.stream(t.Context(), req, nil, "main", "m", log.emit) }()
	w.says(
		fmt.Sprintf(codexUsage, "main", "m", 100, 100),
		fmt.Sprintf(codexStarted, "main", "a", "/root/read_tests"),
		fmt.Sprintf(codexTurn, "a", "a1", "m"),
		fmt.Sprintf(codexStarted, "main", "b", "/root/two"),
		fmt.Sprintf(codexTurn, "b", "b1", "m"),
		fmt.Sprintf(codexStarted, "a", "c", "/root/read_tests/inner"),
		fmt.Sprintf(codexTurn, "c", "c1", "m"),
		// A thread of another turn is not one of this agent's subagents.
		fmt.Sprintf(codexTurn, "x", "x1", "other"),
		fmt.Sprintf(codexCall, 1, "a", "a1", "1", "sql_query"),
		fmt.Sprintf(codexCall, 2, "b", "b1", "1", "sql_query"),
	)
	for range 2 {
		<-arrived
	}

	stop, two := req.stopper(s.interrupt), log.row(t, "Two", "working")
	if stop("b") == nil || stop("") == nil {
		t.Fatal("stopped a subagent by the agent's own name")
	}
	if err := stop(two.ID); err != nil {
		t.Fatal(err)
	}
	w.hears(`"turn/interrupt"`, `"threadId":"b"`, `"turnId":"b1"`)
	w.says(`{"id":"stop","result":{}}`, fmt.Sprintf(codexEnded, "b", "b1", "interrupted"))
	<-dropped
	log.row(t, "Two", "stopped")
	if stop(two.ID) == nil {
		t.Fatal("stopped a subagent twice")
	}
	w.says(`{"method":"item/tool/requestUserInput","id":3,"params":{"threadId":"c","turnId":"c1","questions":[{"id":"q","question":"Go on?"}]}}`)
	w.hears(`"id":3`, `"answers":["Yes"]`)
	if q := <-asked; q.By != "Inner" || q.Title != "Go on?" {
		t.Fatalf("%+v", q)
	}

	// The turn lasts as long as its subagents, and one can get more to do.
	w.says(
		fmt.Sprintf(codexAnswer, "main", "m", "Started three readers."),
		fmt.Sprintf(codexEnded, "main", "m", "completed"),
		fmt.Sprintf(codexUsage, "a", "a1", 30, 30),
		fmt.Sprintf(codexUsage, "a", "a1", 30, 30),
		fmt.Sprintf(codexUsage, "a", "a1", 50, 20),
		fmt.Sprintf(codexEnded, "c", "c1", "failed"),
	)
	release <- true
	w.hears(`"id":1`, `"success":true`, `"rows"`)
	w.says(
		fmt.Sprintf(codexAnswer, "a", "a1", "Two tests fail."),
		fmt.Sprintf(codexTurn, "c", "c2", "m"),
		fmt.Sprintf(codexEnded, "a", "a1", "completed"),
		fmt.Sprintf(codexAnswer, "c", "c2", "Read again."),
		fmt.Sprintf(codexEnded, "c", "c2", "completed"),
	)
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	w.hearsNoMore()
	want := `Read tests: finished, 1 [used sql_query] "Two tests fail."` + "\n" + `Two: stopped, 0 [] ""` + "\n" + `Inner: finished, 0 [] "Read again."`
	if got := log.summary(); got != want || !slices.Equal(log.main, []string{"Started three readers."}) {
		t.Fatalf("%s\n%q", got, log.main)
	}
	if u := log.usage; u.TotalTokens != 150 || u.InputTokens != 150 || u.Helped.Total != 50 || u.Helped.Input != 50 || u.ContextUsed != 100 || u.ContextWindow != 1000 {
		t.Fatalf("%+v", u)
	}
}

func TestCodexRefusesCallsOfOtherThreads(t *testing.T) {
	working := fmt.Sprintf(codexTurn, "a", "a1", "m")
	for name, tc := range map[string]struct {
		calls  int32
		frames []string
	}{
		"an unknown thread":             {0, []string{fmt.Sprintf(codexCall, 1, "x", "x1", "1", "t")}},
		"a subagent of another turn":    {0, []string{fmt.Sprintf(codexTurn, "x", "x1", "other"), fmt.Sprintf(codexCall, 1, "x", "x1", "1", "t")}},
		"another turn of a subagent":    {0, []string{working, fmt.Sprintf(codexCall, 1, "a", "a0", "1", "t")}},
		"a subagent that has ended":     {0, []string{working, fmt.Sprintf(codexEnded, "a", "a1", "completed"), fmt.Sprintf(codexCall, 1, "a", "a1", "1", "t")}},
		"a subagent in the main thread": {0, []string{working, fmt.Sprintf(codexCall, 1, "main", "a1", "1", "t")}},
		"the main agent after its turn": {0, []string{working, fmt.Sprintf(codexEnded, "main", "m", "completed"), fmt.Sprintf(codexCall, 1, "main", "m", "1", "t")}},
		"the same request again":        {1, []string{working, fmt.Sprintf(codexCall, 1, "a", "a1", "1", "t"), fmt.Sprintf(codexCall, 1, "a", "a1", "2", "t")}},
		"the same call again":           {1, []string{working, fmt.Sprintf(codexCall, 1, "a", "a1", "1", "t"), fmt.Sprintf(codexCall, 2, "a", "a1", "1", "t")}},
	} {
		t.Run(name, func(t *testing.T) {
			var log report
			var calls atomic.Int32
			req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
				calls.Add(1)
				return "secret", nil
			})
			w, _ := newWire(t)
			s := &session{in: w, out: bufio.NewScanner(strings.NewReader(strings.Join(tc.frames, "\n"))), cancel: func() {}}
			if err := s.stream(t.Context(), req, nil, "main", "m", log.emit); !errors.Is(err, protocolError) || calls.Load() > tc.calls {
				t.Fatal(err, calls.Load())
			}
		})
	}
}

func TestCodexSubagentEndsWithTheAccount(t *testing.T) {
	w, lines := newWire(t)
	s := &session{in: w, out: lines, cancel: w.hangUp}
	var log report
	var live atomic.Bool
	live.Store(true)
	req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
		live.Store(false)
		return "secret", nil
	})
	req.current = live.Load
	turn := make(chan error, 1)
	go func() { turn <- s.stream(t.Context(), req, nil, "main", "m", log.emit) }()
	w.says(fmt.Sprintf(codexTurn, "a", "a1", "m"), fmt.Sprintf(codexCall, 1, "a", "a1", "1", "sql_query"))
	if err := ends(t, turn); !errors.Is(err, accountChanged) {
		t.Fatal(err)
	}
	w.hearsNoMore()
}

const (
	claudeTestSession = "d09948e4-4709-4f83-8810-77aedb25fa18"
	claudeState       = `{"type":"system","subtype":"session_state_changed","state":%q}`
	claudeStarted     = `{"type":"system","subtype":"task_started","task_id":%q,"task_type":%q,"description":%q,"subagent_type":"general-purpose"}`
	claudeEnded       = `{"type":"system","subtype":"task_notification","task_id":%q,"status":%q,"summary":%q}`
	claudeAsks        = `{"type":"control_request","request_id":%q,"request":{"subtype":"can_use_tool","tool_name":"mcp__gaterook__call_tool","tool_use_id":%[1]q,"agent_id":%q,"input":{}}}`
	claudeResult      = `{"type":"result","session_id":"` + claudeTestSession + `","subtype":"success","result":%q,"usage":{"input_tokens":1},"modelUsage":{"opus":{"inputTokens":%d,"outputTokens":5,"contextWindow":1000},"haiku":{"inputTokens":%[2]d,"cacheReadInputTokens":3}}}`
)

func claudeTurn(t *testing.T, log *report) (*wire, *claudeStream, Request, chan error) {
	w, lines := newWire(t)
	p := &claudeStream{input: w, lines: lines}
	req := log.request(nil)
	req.Session = claudeTestSession
	turn := make(chan error, 1)
	go func() { turn <- p.turn(t.Context(), req, 0, log.emit) }()
	w.hears(`"content":"Go"`)
	w.hears(`"subtype":"get_usage"`)
	return w, p, req, turn
}

func TestClaudeSubagentsReportAndStop(t *testing.T) {
	var log report
	w, p, req, turn := claudeTurn(t, &log)
	w.says(
		fmt.Sprintf(claudeState, "idle"),
		fmt.Sprintf(claudeState, "running"),
		fmt.Sprintf(claudeStarted, "a", "local_agent", "Read\n the tests"),
		fmt.Sprintf(claudeStarted, "b", "local_agent", ""),
		fmt.Sprintf(claudeStarted, "shell", "local_bash", "Not a subagent"),
		strings.Replace(fmt.Sprintf(claudeStarted, "own", "local_agent", "Housekeeping"), `"task_id"`, `"ambient":true,"task_id"`, 1),
		fmt.Sprintf(claudeAsks, "t1", "a"),
	)
	w.hears(`"behavior":"allow"`, `"request_id":"t1"`)
	// The tool channel names the call that it serves.
	req.by("t1").did(Step{Kind: "used", Name: "sql_query"})
	req.by("t0").did(Step{Kind: "read", Name: "main.go"})
	req.by("").did(Step{Kind: "read", Name: "README.md"})

	stop, helper := req.stopper(p.stop), log.row(t, "general-purpose", "working")
	if stop("b") == nil || stop(helper.ID) != nil {
		t.Fatal("a subagent is stopped by GateRook's name for it only")
	}
	w.hears(`"subtype":"stop_task"`, `"task_id":"b"`)
	w.says(
		// The agent answers while its subagents work, and once more when they are done.
		fmt.Sprintf(claudeResult, "Two readers are at work.", 100),
		fmt.Sprintf(claudeEnded, "b", "stopped", "general-purpose"),
		fmt.Sprintf(claudeEnded, "a", "completed", "Two tests fail."),
		fmt.Sprintf(claudeEnded, "a", "failed", "A late report."),
		`{"type":"system","subtype":"init","session_id":"`+claudeTestSession+`","state":7}`,
		fmt.Sprintf(claudeResult, "", 300),
		fmt.Sprintf(claudeResult, "Both have reported.", 400),
		fmt.Sprintf(claudeState, "idle"),
	)
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	if stop(helper.ID) == nil {
		t.Fatal("stopped a subagent twice")
	}
	w.hearsNoMore()
	want := `Read the tests: finished, 1 [used sql_query] "Two tests fail."` + "\n" + `general-purpose: stopped, 0 [] ""`
	if got := log.summary(); got != want {
		t.Fatal(got)
	}
	if !slices.Equal(log.main, []string{"read main.go", "read README.md", "Two readers are at work.", "Both have reported."}) {
		t.Fatalf("%q", log.main)
	}
	if u := log.usage; u.TotalTokens != 808 || u.OutputTokens != 5 || u.CachedTokens != 3 {
		t.Fatalf("%+v", u)
	}
}

func TestClaudeWorkflowIsOneSubagent(t *testing.T) {
	var log report
	w, _, req, turn := claudeTurn(t, &log)
	w.says(
		fmt.Sprintf(claudeStarted, "w", "local_workflow", "Two readers"),
		`{"type":"system","subtype":"task_progress","task_id":"w","workflow_progress":[{"type":"workflow_agent","agentId":"h1"},{"type":"workflow_agent"}]}`,
		fmt.Sprintf(claudeAsks, "t1", "h1"),
	)
	w.hears(`"behavior":"allow"`)
	req.by("t1").did(Step{Kind: "used", Name: "sql_query"})
	w.says(fmt.Sprintf(claudeEnded, "w", "completed", `Dynamic workflow "Two readers" completed`), fmt.Sprintf(claudeResult, "Done", 1))
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	if got := log.summary(); got != `Two readers: finished, 1 [used sql_query] ""` || !slices.Equal(log.main, []string{"Done"}) {
		t.Fatal(got, log.main)
	}
}

func TestClaudeTurnWithoutAnAnswerFails(t *testing.T) {
	var log report
	w, _, _, turn := claudeTurn(t, &log)
	w.says(fmt.Sprintf(claudeState, "running"), fmt.Sprintf(claudeResult, " ", 1), fmt.Sprintf(claudeState, "idle"))
	if err := ends(t, turn); !errors.Is(err, protocolError) || len(log.main) != 0 {
		t.Fatal(err, log.main)
	}
}

func TestTeamLimitsWhatItKeeps(t *testing.T) {
	var log report
	team := newTeam(log.emit)
	team.start("a", strings.Repeat("é", 300))
	team.start("", "No handle")
	team.start("empty", " \x00\n")
	for i := range 40 {
		team.did("a", Step{Kind: "read", Name: fmt.Sprint(i)})
	}
	team.did("a", Step{Kind: "read", Name: "39"})
	team.end("a", "finished", strings.Repeat("é", 5000))
	a := log.rows[0]
	if len(log.rows) != 2 || log.rows[1].Title != "A task" || len([]rune(a.Title)) != maxSubagentTitle || len([]rune(a.Answer)) != maxSubagentAnswer ||
		len(a.Steps) != maxSubagentSteps || a.Count != 40 || a.Steps[0].Name != "15" || a.Steps[24].Name != "39" {
		t.Fatalf("%+v", log.rows)
	}
	for i := range 2 * maxSubagents {
		team.start(fmt.Sprint("many", i), "More")
	}
	if len(log.rows) != maxSubagents {
		t.Fatal(len(log.rows))
	}
	var none Request
	none.team.start("a", "A")
	none.team.acts("b", "a")
	none.team.end("a", "finished", "")
	none.by("a").did(Step{Kind: "read", Name: "main.go"})
	if none.stopper(func(string) error { return nil })("a") == nil {
		t.Fatal("a turn without subagents has some")
	}
}

func TestQuestionsNameWhoAsks(t *testing.T) {
	var log report
	var asked []string
	req := log.request(nil)
	req.Ask = func(_ context.Context, questions []Question) (map[string]string, error) {
		for _, q := range questions {
			asked = append(asked, q.By+": "+q.Title)
		}
		return nil, nil
	}
	req.Confirm = func(_ context.Context, e Edit) bool {
		asked = append(asked, e.By+": "+e.Title)
		return true
	}
	// A tool call can arrive before the app has said whose it is.
	subagent, agent := req.by("call"), req.by("")
	req.team.start("a", "Read the tests")
	req.team.acts("call", "a")
	questions := []Question{{Title: "Go on?"}, {Title: "And then?"}}
	for _, r := range []Request{subagent, agent} {
		r.Ask(t.Context(), questions)
		r.Confirm(t.Context(), Edit{Title: "a.go"})
	}
	if want := []string{"Read the tests: Go on?", "Read the tests: And then?", "Read the tests: a.go", ": Go on?", ": And then?", ": a.go"}; !slices.Equal(asked, want) {
		t.Fatalf("%q", asked)
	}
}

func TestCallerIsAnAnnouncedCall(t *testing.T) {
	team := newTeam(func(Event) {})
	var none Request
	if none.team.caller("read", nil) != "" || team.caller("read", nil) != "" {
		t.Fatal("no call was announced")
	}
	team.opens("", "read", nil)
	team.opens("1", "read", []byte(`{"path":"a","root":0}`))
	team.opens("2", "read", []byte(`{"path":"b"}`))
	team.opens("2", "read", []byte(`{"path":"b","root":0}`))
	for _, call := range []struct{ tool, args, want string }{
		{"write", `{"root":0,"path":"a"}`, ""},
		// Two calls of this tool are open, and it is neither.
		{"read", `{"path":"c"}`, ""},
		{"read", `{ "root": 0, "path": "b" }`, "2"},
		{"read", `{"root":0,"path":"b","note":"added"}`, "1"},
		{"read", `{"path":"a","root":0}`, ""},
	} {
		if got := team.caller(call.tool, []byte(call.args)); got != call.want {
			t.Fatal(call, got)
		}
	}
}

func TestCallWaitsShortlyForItsReport(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		team, began := newTeam(func(Event) {}), time.Now()
		took := func(ctx context.Context, id string, want time.Duration) {
			t.Helper()
			if team.await(ctx, id); time.Since(began) != want {
				t.Fatal(time.Since(began))
			}
			began = time.Now()
		}
		team.opens("known", "", nil)
		took(t.Context(), "known", 0)
		took(t.Context(), "", 0)
		time.AfterFunc(100*time.Millisecond, func() { team.opens("other", "", nil) })
		time.AfterFunc(300*time.Millisecond, func() { team.opens("late", "", nil) })
		took(t.Context(), "late", 300*time.Millisecond)
		took(t.Context(), "never", time.Second)
		ended, cancel := context.WithCancel(t.Context())
		cancel()
		took(ended, "never", 0)
	})
}

func TestSharedCheckBeginsAfterItsQuestion(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		signedIn, checks := true, 0
		check := shared(func() bool {
			checks++
			found := signedIn
			time.Sleep(time.Second)
			return found
		})
		answers := make(chan bool, 6)
		go func() { answers <- check() }()
		synctest.Wait()
		signedIn = false
		for range 5 {
			go func() { answers <- check() }()
		}
		if !<-answers {
			t.Fatal("the first question was asked in time")
		}
		for range 5 {
			if <-answers {
				t.Fatal("used a check that began before the question")
			}
		}
		if checks != 2 {
			t.Fatal("checks", checks)
		}
		signedIn = true
		if !check() || checks != 3 {
			t.Fatal("kept an old answer")
		}
	})
}

func TestBridgeServesSubagentsSideBySide(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var log report
	arrived, release, dropped := make(chan bool, 40), make(chan bool), make(chan bool, 40)
	req := log.request(func(ctx context.Context, _ string, _ json.RawMessage) (string, error) {
		arrived <- true
		select {
		case <-release:
			return "rows", nil
		case <-ctx.Done():
			dropped <- true
			return "", ctx.Err()
		}
	})
	b, _, err := openBridge(ctx, req, nil)
	if err != nil {
		t.Fatal(err)
	}
	type reply struct {
		code int
		body string
	}
	post := func(body string) reply {
		w := httptest.NewRecorder()
		b.ServeHTTP(w, httptest.NewRequest("POST", b.endpoint(), strings.NewReader(body)))
		return reply{w.Code, w.Body.String()}
	}
	call := func(id int, toolUse string) string {
		return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":"call_tool","arguments":{"tool":"t%[1]d"},"_meta":{"claudecode/toolUseId":%q,"progressToken":1}}}`, id, toolUse)
	}
	post(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`)
	post(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	req.team.start("a", "Reader")
	req.team.acts("use", "a")
	replies := map[int]chan reply{}
	send := func(id int, toolUse string) {
		answer := make(chan reply, 1)
		replies[id] = answer
		go func() { answer <- post(call(id, toolUse)) }()
	}
	send(10, "use")
	send(11, "main")
	for range 2 {
		<-arrived
	}
	if r := post(call(10, "use")); !strings.Contains(r.body, `"error"`) || len(arrived) != 0 {
		t.Fatal("ran a call twice", r)
	}
	// Nobody waits for the call of a stopped subagent.
	if r := post(`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":10,"reason":"stopped"}}`); r.code != 202 {
		t.Fatal(r)
	}
	<-dropped
	if r := <-replies[10]; r.code != 403 || strings.Contains(r.body, "rows") {
		t.Fatal(r)
	}
	release <- true
	if r := <-replies[11]; !strings.Contains(r.body, "rows") {
		t.Fatal(r)
	}
	send(12, "use")
	<-arrived
	release <- true
	<-replies[12]
	if log.summary() != `Reader: working, 1 [used t12] ""` || !slices.Equal(log.main, []string{"used t11"}) {
		t.Fatal(log.summary(), log.main)
	}

	// A call above the limit waits for its turn, and is dropped with the session.
	for id := range cap(b.slots) + 1 {
		send(100+id, "")
	}
	for range cap(b.slots) {
		<-arrived
	}
	time.Sleep(20 * time.Millisecond)
	if len(arrived) != 0 {
		t.Fatal("no limit")
	}
	release <- true
	<-arrived
	cancel()
	served := 0
	for id := range cap(b.slots) + 1 {
		if r := <-replies[100+id]; strings.Contains(r.body, "rows") {
			served++
		}
	}
	if served > 1 {
		t.Fatal("answered after the end", served)
	}
}

func TestSubagentsCannotOverwriteEachOther(t *testing.T) {
	root := temp(t)
	req := Request{Profile: temp(t), Directories: []string{root}, Confirm: allowed}
	files, err := openRoots(req)
	if err != nil {
		t.Fatal(err)
	}
	defer files.close()
	for round := range 20 {
		var written atomic.Int32
		var work sync.WaitGroup
		for author := range 8 {
			work.Go(func() {
				args := fmt.Sprintf(`{"root":0,"path":"file%d","text":"by %d","revision":"new"}`, round, author)
				if _, err := files.invoke(t.Context(), req, "workspace_write", json.RawMessage(args)); err == nil {
					written.Add(1)
				}
			})
		}
		work.Wait()
		if written.Load() != 1 {
			t.Fatal("writes of the same revision", written.Load())
		}
	}
}
