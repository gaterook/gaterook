package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// answerNext waits for the question on the screen and answers it.
func answerNext(t *testing.T, s *Service, value string) agents.Question {
	t.Helper()
	for start := time.Now(); time.Since(start) < 10*time.Second; time.Sleep(time.Millisecond) {
		st, _, err := s.read()
		if err != nil {
			t.Error(err)
			return agents.Question{}
		}
		r := st.Runs[0]
		if r.Status != "Needs you" || len(r.Questions) != 1 {
			continue
		}
		q := r.Questions[0]
		if _, err := s.control(t.Context(), "run.answer", encodeRun(t, command{ID: r.ID, Revision: r.Revision, Answers: map[string]string{q.ID: value}})); err != nil {
			t.Error(err)
		}
		return q
	}
	t.Error("no question")
	return agents.Question{}
}

func TestRunKeepsItsSubagents(t *testing.T) {
	at := time.Date(2026, 12, 22, 9, 30, 0, 0, time.UTC)
	r := &run{summary: summary{Agent: "codex", Checkouts: []checkout{{Name: "web"}, {Name: "api"}}}}
	report := func(a agents.Subagent) { r.record(agents.Event{Kind: "subagent", Subagent: &a}, at) }
	steps := []agents.Step{{Kind: "read", Name: "main.go", Root: 1}, {Kind: "used", Name: "sql_query", Root: 1}}
	report(agents.Subagent{ID: "one", Title: "Read", State: "working", Started: at})
	report(agents.Subagent{ID: "two", Title: "Test", State: "working", Started: at})
	report(agents.Subagent{ID: "one", Title: "Read", State: "finished", Steps: steps, Count: 2, Answer: "Found it.", Started: at, Ended: at})
	if len(r.Subagents) != 2 || r.Subagents[0].State != "finished" || r.Subagents[0].Answer != "Found it." || r.Subagents[1].ID != "two" {
		t.Fatal(r.Subagents)
	}
	if !slices.Equal(r.Subagents[0].Steps, []agents.Step{{Kind: "read", Name: "api/main.go"}, {Kind: "used", Name: "sql_query"}}) || steps[0].Name != "main.go" || len(r.Messages) != 0 {
		t.Fatal("steps", r.Subagents[0].Steps, steps, r.Messages)
	}
	r.endSubagents(at.Add(time.Minute))
	if r.Subagents[0].State != "finished" || !r.Subagents[0].Ended.Equal(at) || r.Subagents[1].State != "stopped" || !r.Subagents[1].Ended.Equal(at.Add(time.Minute)) {
		t.Fatal(r.Subagents)
	}

	// The ones that ended first make room, also for long reports.
	for i := range maxSubagents {
		report(agents.Subagent{ID: fmt.Sprint(i), State: "working"})
	}
	if len(r.Subagents) != maxSubagents || r.Subagents[0].ID != "0" {
		t.Fatal(len(r.Subagents), r.Subagents[0])
	}
	report(agents.Subagent{ID: "50", State: "finished"})
	report(agents.Subagent{ID: "last", State: "working"})
	if len(r.Subagents) != maxSubagents || slices.ContainsFunc(r.Subagents, func(a agents.Subagent) bool { return a.ID == "50" }) || r.Subagents[0].ID != "0" {
		t.Fatal("dropped one at work", len(r.Subagents))
	}
	r.Subagents = nil
	// Each of these characters takes six bytes in the reply.
	for i := range maxSubagents {
		report(agents.Subagent{ID: fmt.Sprint("long", i), State: "finished", Answer: strings.Repeat("<", 2000)})
	}
	if data, err := json.Marshal(r.Subagents); err != nil || len(data) > maxSubagentBytes || len(r.Subagents) < 10 || r.Subagents[len(r.Subagents)-1].ID != fmt.Sprint("long", maxSubagents-1) {
		t.Fatal(len(data), len(r.Subagents), err)
	}
}

func TestStoppedRunEndsItsSubagents(t *testing.T) {
	for _, tc := range []struct{ how, status, state string }{{"stop", "Stopped", "stopped"}, {"failure", "Failed", "working"}} {
		s := twoApps(t, run{Binding: "codex account", Session: "opaque", Messages: []message{{Role: "You", Text: "Fix it"}},
			summary: summary{ID: "run", Agent: "codex", Revision: 5, Status: "Running", Mode: "manual"}})
		ctx, cancel := context.WithCancel(t.Context())
		job := &turn{cancel: cancel}
		s.turns["run"] = job
		s.jobs.Add(1)
		s.work(ctx, storedRun(t, s), job, "Fix it", func(ctx context.Context, _ agents.Request, emit func(agents.Event)) error {
			emit(agents.Event{Kind: "subagent", Subagent: &agents.Subagent{ID: "one", State: "working"}})
			if tc.how == "failure" {
				return denied
			}
			// The page has not read the latest events, and a page from before the turn
			// doesn't know this turn.
			alterState(t, s, func(st *state) { st.Runs[0].Since = 5 })
			for revision, want := range map[int64]error{4: stale, 1000: stale, 5: nil} {
				if _, err := s.control(t.Context(), "run.stop", encodeRun(t, command{ID: "run", Revision: revision})); !errors.Is(err, want) {
					t.Error("stop at", revision, err)
				}
				if want == nil {
					break
				}
			}
			<-ctx.Done()
			return ctx.Err()
		})
		if r := storedRun(t, s); r.Status != tc.status || len(r.Subagents) != 1 || r.Subagents[0].State != tc.state {
			t.Fatal(tc.how, r.Status, r.Subagents)
		}
	}
}

func TestOneSubagentCanBeStopped(t *testing.T) {
	s := twoApps(t, run{Binding: "codex account", Session: "opaque", Messages: []message{{Role: "You", Text: "Fix it"}},
		summary: summary{ID: "run", Agent: "codex", Revision: 5, Status: "Running", Mode: "manual"}})
	stop := func(input string) error {
		_, err := s.Handle(t.Context(), "run.subagent.stop", []byte(input))
		return err
	}
	type view struct {
		Subagents []agents.Subagent
		Stoppable bool
	}
	read := func() (v view) {
		t.Helper()
		result, err := s.Handle(t.Context(), "run.items", []byte(`{"id":"run"}`))
		if err != nil || json.Unmarshal(encodeRun(t, result), &v) != nil {
			t.Error(err)
		}
		return v
	}
	var stopped []string
	halt := func(id string) error {
		// What the app reports about its other work meanwhile must get through.
		if !s.mu.TryLock() {
			t.Error("blocked the service while the app answers")
		} else {
			s.mu.Unlock()
		}
		if id != "one" {
			return denied
		}
		stopped = append(stopped, id)
		return nil
	}
	job := &turn{cancel: func() {}}
	s.turns["run"] = job
	s.jobs.Add(1)
	s.work(t.Context(), storedRun(t, s), job, "Fix it", func(_ context.Context, _ agents.Request, emit func(agents.Event)) error {
		emit(agents.Event{Kind: "subagent", Subagent: &agents.Subagent{ID: "one", State: "working"}})
		if v := read(); v.Stoppable || len(v.Subagents) != 1 || !errors.Is(stop(`{"id":"run","subagent":"one"}`), stale) {
			t.Error("this app has no way to stop one", v)
		}
		emit(agents.Event{Kind: "session", Session: "opaque", Stop: halt})
		if !read().Stoppable {
			t.Error("cannot stop one")
		}
		for _, input := range []string{`{}`, `{"id":"run"}`, `{"subagent":"one"}`, `{"id":"run","subagent":"one","all":true}`} {
			if !errors.Is(stop(input), invalid) {
				t.Error("accepted", input)
			}
		}
		for _, input := range []string{`{"id":"other","subagent":"one"}`, `{"id":"run","subagent":"two"}`} {
			if !errors.Is(stop(input), stale) {
				t.Error("accepted", input)
			}
		}
		if err := stop(`{"id":"run","subagent":"one"}`); err != nil {
			t.Error(err)
		}
		if _, err := s.control(t.Context(), "run.stop", encodeRun(t, command{ID: "run", Revision: storedRun(t, s).Revision})); err != nil {
			t.Error(err)
		}
		if read().Stoppable || !errors.Is(stop(`{"id":"run","subagent":"one"}`), stale) {
			t.Error("stopped one of a run that ends")
		}
		return nil
	})
	if !slices.Equal(stopped, []string{"one"}) {
		t.Fatal(stopped)
	}
	if v := read(); v.Stoppable || !errors.Is(stop(`{"id":"run","subagent":"one"}`), stale) || len(stopped) != 1 {
		t.Fatal("stopped one of an ended turn", v)
	}
	// A conversation that fills the reply keeps it.
	alterState(t, s, func(st *state) {
		st.Runs[0].Subagents = []agents.Subagent{{ID: "one", Answer: strings.Repeat("x", 2000)}}
		st.Runs[0].Messages = []message{{Role: "codex", Text: strings.Repeat("x", ipc.MaxReplyBytes-1500)}}
	})
	if v := read(); len(v.Subagents) != 0 {
		t.Fatal("crowded out the conversation")
	}
}

// Subagents ask side by side. One question is on the screen at a time, and that
// of a stopped subagent leaves it.
func TestQuestionsWaitInLine(t *testing.T) {
	s := twoApps(t, run{Binding: "codex account", Session: "opaque", Since: 5, Messages: []message{{Role: "You", Text: "Fix it"}},
		summary: summary{ID: "run", Agent: "codex", Revision: 5, Status: "Running", Mode: "manual"}})
	job := &turn{cancel: func() {}}
	s.turns["run"] = job
	s.jobs.Add(1)
	s.work(t.Context(), storedRun(t, s), job, "Fix it", func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		type reply struct {
			text string
			err  error
		}
		ask := func(ctx context.Context, title string) chan reply {
			got := make(chan reply, 1)
			go func() {
				answers, err := req.Ask(ctx, []agents.Question{{ID: "q", Title: title}})
				got <- reply{answers["q"], err}
			}()
			return got
		}
		shown := func(title string) {
			t.Helper()
			for start := time.Now(); time.Since(start) < 10*time.Second; time.Sleep(time.Millisecond) {
				if q := storedRun(t, s).Questions; len(q) == 1 && q[0].Title == title {
					return
				}
			}
			t.Error("not on the screen:", title)
		}
		gone, withdraw := context.WithCancel(ctx)
		first := ask(gone, "First")
		shown("First")
		old := storedRun(t, s).Questions[0].ID
		ended, end := context.WithCancel(ctx)
		inLine := ask(ended, "Never")
		end()
		if r := <-inLine; !errors.Is(r.err, context.Canceled) {
			t.Error("asked for nobody", r)
		}
		second := ask(ctx, "Second")
		for range 20 {
			time.Sleep(time.Millisecond)
			if q := storedRun(t, s).Questions; len(q) != 1 || q[0].ID != old {
				t.Error("a call in line took the question away", q)
				break
			}
		}
		withdraw()
		if r := <-first; !errors.Is(r.err, context.Canceled) {
			t.Error(r)
		}
		shown("Second")
		// The answer to a question that is gone never reaches the next one. The rest
		// of the agent's work goes on, so the page is some events behind.
		if _, err := s.control(t.Context(), "run.answer", encodeRun(t, command{ID: "run", Revision: storedRun(t, s).Revision, Answers: map[string]string{old: "No"}})); err == nil {
			t.Error("answered another question")
		}
		behind := storedRun(t, s)
		emit(agents.Event{Kind: "delta", Text: "Meanwhile"})
		if _, err := s.control(t.Context(), "run.answer", encodeRun(t, command{ID: "run", Revision: behind.Revision, Answers: map[string]string{behind.Questions[0].ID: "Yes"}})); err != nil {
			t.Error("refused an answer from a page that is behind", err)
		}
		if r := <-second; r.err != nil || r.text != "Yes" {
			t.Error(r)
		}
		alone, leave := context.WithCancel(ctx)
		last := ask(alone, "Last")
		shown("Last")
		leave()
		<-last
		if r := storedRun(t, s); r.Status != "Running" || len(r.Questions) != 0 {
			t.Error("a question without a reader", r.Status, r.Questions)
		}
		return nil
	})
}
