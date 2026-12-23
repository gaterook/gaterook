package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/grai"
)

// desk is a run whose turns a test plays. The test also says what GRAI records.
type desk struct {
	*testing.T
	s       *Service
	turns   chan agents.Request
	end     chan error
	mu      sync.Mutex
	reports map[string]func(string)
	follows map[string]int
}

func atDesk(t *testing.T, test func(*desk)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		d := &desk{T: t, turns: make(chan agents.Request), end: make(chan error), reports: map[string]func(string){}, follows: map[string]int{}}
		d.s = twoApps(t, run{Binding: "codex account", summary: summary{ID: "run", Agent: "codex", Mode: "manual", Revision: 1, Status: "In review"}})
		t.Cleanup(d.s.jobs.Wait)
		d.s.follow = func(ctx context.Context, _ string, q grai.Request, report func(string)) {
			d.mu.Lock()
			d.follows[q.Handle]++
			d.reports[q.Handle] = report
			d.mu.Unlock()
			<-ctx.Done()
		}
		test(d)
	})
}

// play is a turn of the agent. It lasts until the test ends it or the run stops.
func (d *desk) play(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
	emit(agents.Event{Kind: "session", Session: "opaque"})
	select {
	case d.turns <- req:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-d.end:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (d *desk) do(method string, p command) error {
	d.Helper()
	p.ID, p.Revision = "run", storedRun(d.T, d.s).Revision
	_, err := d.s.direct(d.Context(), method, encodeRun(d.T, p), oneModel("codex account"), d.play)
	synctest.Wait()
	return err
}

func (d *desk) send(text string, queue bool) {
	d.Helper()
	if err := d.do("run.send", command{Text: text, Queue: queue}); err != nil {
		d.Fatal(text, err)
	}
}

// turn is the one that has begun by now.
func (d *desk) turn() (string, *grai.Client) {
	d.Helper()
	req := d.begun()
	return req.Prompt, req.Services.(*grai.Client)
}

func (d *desk) begun() agents.Request {
	d.Helper()
	synctest.Wait()
	select {
	case req := <-d.turns:
		synctest.Wait()
		return req
	default:
		d.Fatal("no turn has begun", storedRun(d.T, d.s).Status)
		return agents.Request{}
	}
}

// finish ends the turn of the agent.
func (d *desk) finish() {
	d.Helper()
	d.finishWith(nil)
}

func (d *desk) finishWith(err error) {
	d.Helper()
	synctest.Wait()
	select {
	case d.end <- err:
	default:
		d.Fatal("the agent does not work")
	}
	synctest.Wait()
}

func (d *desk) quiet() {
	d.Helper()
	synctest.Wait()
	select {
	case req := <-d.turns:
		d.Fatal("began a turn", req.Prompt)
	default:
	}
}

// graiSays gives the follower of a request the state that GRAI recorded.
func (d *desk) graiSays(handle, state string) {
	d.Helper()
	synctest.Wait()
	d.mu.Lock()
	report := d.reports[handle]
	d.mu.Unlock()
	if report == nil {
		d.Fatal("nobody follows", handle)
	}
	report(state)
	synctest.Wait()
}

type page struct {
	Request *struct {
		ID, Connection, Environment, Tool, Endpoint, Policy, Language, Text string
		Change, Partial                                                     bool
		More                                                                int
		Deadline                                                            time.Time
	}
	Decisions map[string]string
	Questions []agents.Question
	Messages  []message
	Tests     map[string]tested
}

func (d *desk) page() (p page) {
	d.Helper()
	synctest.Wait()
	view, err := d.s.Handle(d.Context(), "run.items", []byte(`{"id":"run"}`))
	if err != nil {
		d.Fatal(err)
	}
	data := encodeRun(d.T, view)
	if text := string(data); strings.Contains(text, "ap_") || strings.Contains(text, "ource") || strings.Contains(text, "andle") {
		d.Error("the window learns how GRAI names the request", text)
	}
	if err := json.Unmarshal(data, &p); err != nil {
		d.Fatal(err)
	}
	return p
}

func (d *desk) expect(status string, last string) page {
	d.Helper()
	p := d.page()
	if r := storedRun(d.T, d.s); r.Status != status {
		d.Errorf("%q instead of %q", r.Status, status)
	}
	if last != "" && (len(p.Messages) == 0 || p.Messages[len(p.Messages)-1].Text != last) {
		d.Errorf("the conversation ends with %+v instead of %q", p.Messages[max(0, len(p.Messages)-1):], last)
	}
	return p
}

func (d *desk) waits() *wait {
	d.Helper()
	r := storedRun(d.T, d.s)
	return (&state{}).view(&r, nil, nil).Waits
}

func asking(handle, connection string, left time.Duration) grai.Request {
	return grai.Request{
		Handle: handle, Connection: connection, Environment: "dev", Endpoint: "default", Tool: "sql_execute",
		Policy: "Writes on " + connection + " require approval.", Language: "sql", Text: "UPDATE orders;", Change: true, Deadline: time.Now().UTC().Add(left),
	}
}

func TestRunWaitsForTheDecisionInGrai(t *testing.T) {
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		_, client := d.turn()
		// What the agent says about an approval decides nothing.
		d.expect("Running", "Cancel the order")
		client.Held(asking("ap_later", "cache-dev", 9*time.Minute))
		client.Held(asking("ap_first", "orders-dev", 5*time.Minute))
		client.Held(asking("ap_first", "orders-dev", 5*time.Minute))
		p := d.expect("Needs you", "Cancel the order")
		if q := p.Request; q == nil || q.Connection != "orders-dev" || q.Environment != "dev" || q.Tool != "sql_execute" || q.Endpoint != "default" || q.Language != "sql" ||
			q.Text != "UPDATE orders;" || q.Policy != "Writes on orders-dev require approval." || !q.Change || q.More != 1 || time.Until(q.Deadline) != 5*time.Minute {
			d.Fatalf("%+v", q)
		}
		if w := d.waits(); w == nil || w.Question != "" || w.Request == nil || w.Request.ID != p.Request.ID || w.Request.Connection != "orders-dev" || !w.Request.Change {
			d.Fatalf("%+v", w)
		}

		// Only the desktop opens the request, and only for the run that waits for it.
		handle := func(id, request string) (any, error) {
			return d.s.Handle(d.Context(), "private.run.request", encodeRun(d.T, map[string]string{"id": id, "request": request}))
		}
		if h, err := handle("run", p.Request.ID); err != nil || h != "ap_first" {
			d.Fatal(h, err)
		}
		for _, wrong := range [][2]string{{"other", p.Request.ID}, {"run", "ap_first"}, {"run", "made-up"}} {
			if h, err := handle(wrong[0], wrong[1]); h != nil || !errors.Is(err, denied) {
				d.Error("opened", wrong, h, err)
			}
		}
		if _, err := d.s.Handle(d.Context(), "private.run.request", []byte(`{"id":"run"}`)); !errors.Is(err, invalid) {
			d.Error(err)
		}

		// The run outlasts the agent's turn. A message goes out while the request waits.
		d.finish()
		d.quiet()
		d.expect("Needs you", "")
		d.send("Is it the right order?", true)
		prompt, _ := d.turn()
		if prompt != "Is it the right order?" {
			d.Error(prompt)
		}
		if p := d.expect("Needs you", "Is it the right order?"); p.Request == nil || p.Request.Connection != "orders-dev" {
			d.Error("lost the request", p.Request)
		}
		d.finish()
		d.quiet()

		// Approving one leaves the other. The agent hears about the action that ran.
		d.graiSays("ap_first", grai.Running)
		d.quiet()
		if p := d.expect("Needs you", ""); p.Request.Connection != "cache-dev" || p.Request.More != 0 {
			d.Errorf("%+v", p.Request)
		}
		first := p.Request.ID
		d.graiSays("ap_first", grai.Completed)
		prompt, client = d.turn()
		if !strings.HasPrefix(prompt, "Go on with the task.") || !strings.Contains(prompt, `ap_first, "sql_execute" on "orders-dev": approved, and it ran.`) || strings.Contains(prompt, "ap_later") || strings.Contains(prompt, "UPDATE") {
			d.Error(prompt)
		}
		if p := d.expect("Needs you", "Approved in GRAI. sql_execute ran on orders-dev."); p.Decisions[first] != grai.Completed || len(p.Decisions) != 1 || !p.Messages[len(p.Messages)-1].Note {
			d.Errorf("%+v", p.Decisions)
		}
		if h, err := handle("run", first); h != nil || !errors.Is(err, denied) {
			d.Error("opened a request that has ended", h, err)
		}
		if d.follows["ap_first"] != 1 || d.follows["ap_later"] != 1 {
			d.Error("followed twice", d.follows)
		}

		// A refusal stops the agent at once. It learns the reason with the next message.
		d.send("And then the refund", true)
		client.Heard("ap_later", grai.Rejected)
		p = d.expect("Stopped", "Declined in GRAI. Nothing ran on cache-dev. Tell the agent how to continue.")
		if r := storedRun(d.T, d.s); p.Request != nil || d.s.turns["run"] != nil || len(r.Queued) != 1 || d.waits() != nil {
			d.Errorf("%+v %+v", p.Request, r.summary)
		}
		d.quiet()
	})
}

func TestAgentHearsOnceHowARequestEnded(t *testing.T) {
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		// The agent reads the result before GateRook does.
		client.Heard("ap_one", grai.Running)
		d.expect("Running", "Cancel the order")
		client.Heard("ap_one", grai.Completed)
		d.graiSays("ap_one", grai.Completed)
		d.expect("Running", "Approved in GRAI. sql_execute ran on orders-dev.")
		client.Held(asking("ap_two", "orders-dev", 5*time.Minute))
		// This time GateRook is first.
		d.graiSays("ap_two", grai.Failed)
		client.Heard("ap_two", grai.Failed)
		d.graiSays("ap_two", grai.Completed)
		d.finish()
		d.quiet()
		d.expect("In review", "Approved in GRAI, but sql_execute did not finish on orders-dev. Part of it may have run. Check Activity in GRAI before another attempt.")
		if r := storedRun(d.T, d.s); len(r.Requests) != 2 || r.Requests[1].State != grai.Failed || r.Requests[1].Text != "" || len(r.Messages) != 3 {
			d.Errorf("%+v", r.Requests)
		}

		// The outcome of nothing that this run asked for counts.
		before := storedRun(d.T, d.s).Revision
		d.s.decided("run", "ap_foreign", grai.Completed, true)
		d.s.decided("other", "ap_one", grai.Completed, true)
		if storedRun(d.T, d.s).Revision != before {
			d.Error("took over a foreign request")
		}

		d.send("Thanks", false)
		if prompt, _ := d.turn(); prompt != "Thanks" {
			d.Error("tells it again", prompt)
		}
	})
}

func TestRefusalStopsNothingThatStillWaits(t *testing.T) {
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		client.Held(asking("ap_two", "cache-dev", 6*time.Minute))
		d.graiSays("ap_one", grai.Rejected)
		p := d.expect("Needs you", "Declined in GRAI. Nothing ran on orders-dev.")
		if p.Request == nil || p.Request.Connection != "cache-dev" || p.Request.More != 0 {
			d.Fatalf("%+v", p.Request)
		}
		d.finish()
		d.quiet()
		d.graiSays("ap_two", grai.Cancelled)
		d.expect("Stopped", "GRAI withdrew the request for cache-dev. Nothing ran. Tell the agent how to continue.")
		d.send("Skip it", false)
		prompt, _ := d.turn()
		for _, words := range []string{"Skip it\n", `ap_one, "sql_execute" on "orders-dev": declined.`, `ap_two, "sql_execute" on "cache-dev": withdrawn.`} {
			if !strings.Contains(prompt, words) {
				d.Error("does not say", words, prompt)
			}
		}
	})
}

func TestExpiredRequestAsksTheDeveloperOnce(t *testing.T) {
	const question = "Should I ask for your approval again?"
	expired := func(d *desk) agents.Question {
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		time.Sleep(5 * time.Minute)
		d.graiSays("ap_one", grai.Expired)
		// The agent may still do other work.
		if p := d.expect("Running", "Cancel the order"); len(p.Questions) != 0 || p.Request != nil {
			d.Error(p.Questions, p.Request)
		}
		d.finish()
		d.quiet()
		p := d.expect("Needs you", "Cancel the order")
		at := storedRun(d.T, d.s).Requests[0].Deadline.Local().Format("15:04")
		if len(p.Questions) != 1 || d.s.turns["run"] != nil || !slices.Equal(p.Questions[0].Options, []string{askAgain, leaveIt}) ||
			p.Questions[0].Title != question+"\nThe request expired at "+at+". Nothing ran on orders-dev." || p.Questions[0].Details[0] != "You review the same change with a new deadline." {
			d.Fatal(p.Questions)
		}
		if w := d.waits(); w == nil || w.Question != question || w.Request != nil || w.Since.IsZero() {
			d.Fatalf("%+v", w)
		}
		return p.Questions[0]
	}
	answer := func(d *desk, id, value string) error {
		d.Helper()
		return d.do("run.answer", command{Text: "never sent", Answers: map[string]string{id: value}})
	}

	atDesk(t, func(d *desk) {
		q := expired(d)
		// The question outlasts GateRook itself.
		if err := d.s.Recover(); err != nil {
			d.Fatal(err)
		}
		d.expect("Needs you", "")
		if err := answer(d, "again-other", askAgain); !errors.Is(err, stale) {
			d.Error(err)
		}
		if err := answer(d, q.ID, "Approve"); !errors.Is(err, invalid) {
			d.Error("decided in the conversation", err)
		}
		if err := d.do("run.send", command{Text: "Yes", Queue: true}); err == nil {
			d.Error("queued a message without a turn")
		}
		change(d.T, d.s, func(st *state) { st.Drafts["run"] = draft{Text: "a note", Revision: 3} })
		if err := answer(d, q.ID, askAgain); err != nil {
			d.Fatal(err)
		}
		prompt, client := d.turn()
		if !strings.Contains(prompt, `"sql_execute" on "orders-dev"`) || !strings.Contains(prompt, "exactly the same arguments") || strings.Contains(prompt, "UPDATE") || strings.Contains(prompt, "never sent") {
			d.Error(prompt)
		}
		p := d.expect("Running", askAgain)
		if n := len(p.Messages); n != 3 || p.Messages[1].Role != "codex" || !strings.HasPrefix(p.Messages[1].Text, question) || p.Messages[2].Role != "You" {
			d.Errorf("%+v", p.Messages)
		}
		if st, _, err := d.s.read(); err != nil || st.Drafts["run"].Text != "a note" {
			d.Error("lost the draft", err)
		}
		if err := answer(d, q.ID, askAgain); err == nil {
			d.Error("asked twice")
		}
		// The new request has its own deadline.
		client.Held(asking("ap_two", "orders-dev", 5*time.Minute))
		if p := d.expect("Needs you", askAgain); p.Request == nil || time.Until(p.Request.Deadline) != 5*time.Minute {
			d.Errorf("%+v", p.Request)
		}
		d.finish()
		d.graiSays("ap_two", grai.Completed)
		if prompt, _ := d.turn(); strings.Contains(prompt, "ap_one") {
			d.Error("tells about the first request again", prompt)
		}
	})
	atDesk(t, func(d *desk) {
		q := expired(d)
		if err := answer(d, q.ID, leaveIt); err != nil {
			d.Fatal(err)
		}
		d.expect("Stopped", leaveIt)
		d.quiet()
		if err := answer(d, q.ID, leaveIt); !errors.Is(err, stale) {
			d.Error(err)
		}
		d.send("What did you find?", false)
		if prompt, _ := d.turn(); !strings.Contains(prompt, "expired without a decision. Nothing ran.") {
			d.Error(prompt)
		}
	})
	atDesk(t, func(d *desk) {
		expired(d)
		d.send("Use the test order", false)
		d.turn()
		p := d.expect("Running", "Use the test order")
		if note := p.Messages[len(p.Messages)-2]; !note.Note || !strings.HasPrefix(note.Text, "The request for orders-dev expired at ") || len(p.Questions) != 0 {
			d.Errorf("%+v", p)
		}
	})
	atDesk(t, func(d *desk) {
		expired(d)
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		if p := d.expect("Stopped", ""); len(p.Questions) != 0 || !strings.HasPrefix(p.Messages[len(p.Messages)-1].Text, "The request for orders-dev expired at ") {
			d.Errorf("%+v", p)
		}
		if err := d.do("run.stop", command{}); !errors.Is(err, stale) {
			d.Error(err)
		}
	})
	atDesk(t, func(d *desk) {
		// The agent asks again on its own, so nobody has to answer.
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		client.Heard("ap_one", grai.Expired)
		client.Held(asking("ap_two", "orders-dev", 5*time.Minute))
		// It can be about something else, so the first one says what became of it.
		if p := d.expect("Needs you", ""); !strings.HasPrefix(p.Messages[len(p.Messages)-1].Text, "The request for orders-dev expired at ") {
			d.Errorf("%+v", p.Messages)
		}
		d.graiSays("ap_two", grai.Completed)
		client.Heard("ap_two", grai.Completed)
		d.finish()
		if p := d.expect("In review", ""); len(p.Questions) != 0 {
			d.Error(p.Questions)
		}
	})
}

func TestStoppedRunLeavesItsRequestInGrai(t *testing.T) {
	const waits = "The request for orders-dev still waits in GRAI. If you approve it there, it still runs."
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		d.finish()
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		if p := d.expect("Stopped", waits); p.Request != nil {
			d.Error("still asks", p.Request)
		}
		// GRAI runs what the developer approves there, and the conversation says so.
		d.graiSays("ap_one", grai.Running)
		d.expect("Stopped", waits)
		d.graiSays("ap_one", grai.Completed)
		d.expect("Stopped", "Approved in GRAI. sql_execute ran on orders-dev.")
		d.quiet()
		d.send("Go on", false)
		if prompt, _ := d.turn(); !strings.Contains(prompt, `ap_one, "sql_execute" on "orders-dev": approved, and it ran.`) {
			d.Error(prompt)
		}
	})
	atDesk(t, func(d *desk) {
		// The next turn takes the request up again.
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		d.end <- errors.New("the app went away")
		synctest.Wait()
		d.expect("Failed", waits)
		d.send("Go on", false)
		prompt, client := d.turn()
		if !strings.Contains(prompt, `ap_one, "sql_execute" on "orders-dev": still held by GRAI.`) {
			d.Error(prompt)
		}
		d.graiSays("ap_one", grai.Pending)
		d.expect("Running", "Go on")
		client.Heard("ap_one", grai.Pending)
		if p := d.expect("Needs you", "Go on"); p.Request == nil || p.Request.Text != "UPDATE orders;" || d.follows["ap_one"] != 1 {
			d.Errorf("%+v %v", p.Request, d.follows)
		}
		d.graiSays("ap_one", grai.Unknown)
		d.expect("Running", "GateRook cannot tell how the request for orders-dev ended. Check Activity in GRAI before another attempt.")
		client.Heard("ap_one", grai.Completed)
		d.expect("Running", "Approved in GRAI. sql_execute ran on orders-dev.")
	})
	atDesk(t, func(d *desk) {
		// GateRook starts again while GRAI holds the request.
		change(d.T, d.s, func(st *state) {
			r := &st.Runs[0]
			r.meet(asking("ap_one", "orders-dev", 5*time.Minute), time.Now())
			r.meet(asking("ap_two", "cache-dev", 5*time.Minute), time.Now())
			r.conclude(&r.Requests[1], grai.Running, true, false, time.Now())
		})
		if err := d.s.Recover(); err != nil {
			d.Fatal(err)
		}
		if p := d.expect("Interrupted", "GRAI still runs sql_execute on cache-dev. Activity in GRAI shows how it ends."); len(p.Messages) != 2 || p.Messages[0].Text != waits || p.Request != nil {
			d.Errorf("%+v", p)
		}
		d.s.watchLeft()
		d.s.watchLeft()
		synctest.Wait()
		if d.follows["ap_one"] != 1 || d.follows["ap_two"] != 1 {
			d.Fatal(d.follows)
		}
		d.graiSays("ap_two", grai.Completed)
		d.graiSays("ap_one", grai.Expired)
		if p := d.expect("Interrupted", ""); len(p.Questions) != 0 || !strings.HasPrefix(p.Messages[len(p.Messages)-1].Text, "The request for orders-dev expired at ") {
			d.Errorf("%+v", p)
		}
	})
}

func TestRunRemembersFewEndedRequests(t *testing.T) {
	now := time.Now()
	r := &run{summary: summary{Status: "Running"}}
	r.meet(asking("ap_left", "orders-dev", time.Minute), now)
	r.letGo(now)
	for i := range 3 * maxEndedRequests {
		handle := fmt.Sprint("ap_", i)
		r.meet(asking(handle, "orders-dev", time.Minute), now)
		r.conclude(&r.Requests[len(r.Requests)-1], grai.Completed, true, true, now)
	}
	r.meet(asking("ap_last", "orders-dev", time.Minute), now)
	if n := len(r.Requests); n != maxEndedRequests+2 || r.Requests[0].Handle != "ap_left" || r.Requests[1].Handle != fmt.Sprint("ap_", 2*maxEndedRequests) || r.Requests[n-1].Handle != "ap_last" {
		t.Fatal(n, r.Requests[0].Handle, r.Requests[1].Handle)
	}
	// A request without a deadline comes last, whatever came first.
	none := asking("ap_none", "a", 0)
	none.Deadline = time.Time{}
	r = &run{}
	r.meet(none, now)
	r.meet(asking("ap_two", "b", 2*time.Minute), now)
	r.meet(asking("ap_one", "c", time.Minute), now)
	var order []string
	for _, q := range r.undecided() {
		order = append(order, q.Handle)
	}
	if !slices.Equal(order, []string{"ap_one", "ap_two", "ap_none"}) {
		t.Fatal(order)
	}
}

// An approved action belongs to work that has begun. Only new words need the ticket.
func TestAnApprovedActionNeedsNoTicket(t *testing.T) {
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		_, client := d.turn()
		client.Held(asking("ap_one", "orders-dev", time.Hour))
		// Its ticket system is out of reach from now on.
		change(d.T, d.s, func(st *state) { st.find("run").Ticket = "jira.PAY-1" })
		d.finish()
		d.graiSays("ap_one", grai.Completed)
		if prompt, _ := d.turn(); !strings.HasPrefix(prompt, "Go on with the task.") || !strings.Contains(prompt, "approved, and it ran") {
			d.Error(prompt)
		}
		d.send("And the refund?", true)
		d.finish()
		d.quiet()
		d.expect("In review", "Approved in GRAI. sql_execute ran on orders-dev.")
		if r := storedRun(d.T, d.s); len(r.Queued) != 1 {
			d.Error("lost the message", r.Queued)
		}
	})
}

// GRAI can record a decision at the very moment a turn ends. Nobody is left to go on then,
// so the run must not look as if it worked.
func TestADecisionAtTheEndOfATurnStartsNothing(t *testing.T) {
	s := twoApps(t, run{Binding: "codex account", summary: summary{ID: "run", Agent: "codex", Mode: "manual", Revision: 1, Status: "In review"}})
	t.Cleanup(s.jobs.Wait)
	reports := make(chan func(string))
	s.follow = func(ctx context.Context, _ string, _ grai.Request, report func(string)) {
		reports <- report
		<-ctx.Done()
	}
	began := make(chan agents.Request)
	play := func(ctx context.Context, req agents.Request, _ func(agents.Event)) error {
		began <- req
		<-ctx.Done()
		return ctx.Err()
	}
	do := func(method string, p command) {
		p.ID, p.Revision = "run", storedRun(t, s).Revision
		if _, err := s.direct(t.Context(), method, encodeRun(t, p), oneModel("codex account"), play); err != nil {
			t.Error(method, err)
		}
	}
	// With readers beside them, the end of the turn and the decision take turns at the lock.
	done := make(chan struct{})
	var readers sync.WaitGroup
	for range 2 {
		readers.Go(func() {
			for {
				select {
				case <-done:
					return
				default:
					s.Handle(t.Context(), "run.items", []byte(`{"id":"run"}`))
				}
			}
		})
	}
	for round := range 80 {
		do("run.send", command{Text: "Go on"})
		(<-began).Services.(*grai.Client).Held(asking(fmt.Sprintf("ap_%d", round), "orders-dev", time.Hour))
		report := <-reports
		var both sync.WaitGroup
		both.Go(func() { do("run.stop", command{}) })
		both.Go(func() {
			time.Sleep(time.Duration(round%40) * 100 * time.Microsecond)
			report(grai.Completed)
		})
		both.Wait()
		for over := false; !over; time.Sleep(100 * time.Microsecond) {
			s.mu.Lock()
			over = s.turns["run"] == nil
			s.mu.Unlock()
		}
		if r := storedRun(t, s); r.Status != "Stopped" {
			t.Errorf("%q in round %d, without a turn", r.Status, round)
			break
		}
		change(t, s, func(st *state) { r := st.find("run"); r.Messages, r.Requests = nil, nil })
	}
	close(done)
	readers.Wait()
}
