package workspace

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

// working runs a turn of a stored run, with a stand-in for the AI app.
func working(t *testing.T, r run, app func(ctx context.Context, s *Service, req agents.Request, emit func(agents.Event))) run {
	t.Helper()
	r.Binding, r.Session, r.Messages = "codex account", "opaque", []message{{Role: "You", Text: "Fix it"}}
	r.summary = summary{ID: "run", Agent: "codex", Revision: 5, Status: "Running", Mode: "manual", Next: r.Next}
	s := twoApps(t, r)
	job := &turn{cancel: func() {}, wake: make(chan struct{}, 1)}
	s.turns["run"] = job
	s.jobs.Add(1)
	s.work(t.Context(), storedRun(t, s), job, "Fix it", func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		app(ctx, s, req, emit)
		return nil
	})
	return storedRun(t, s)
}

func words(r run) []string {
	var list []string
	for _, m := range r.Messages {
		list = append(list, m.Role+": "+m.Text)
	}
	return list
}

func TestAnAgentGoesOnWithAQuestionOpen(t *testing.T) {
	type reply struct {
		answers map[string]string
		err     error
	}
	open := func(ctx context.Context, s *Service, req agents.Request) chan reply {
		got := make(chan reply, 1)
		go func() {
			answers, err := req.Ask(ctx, []agents.Question{{ID: "0", Title: "Which color?", Options: []string{"Red", "(Recommended) Blue"}, Unanswered: "Which color?\n- Red\n- Blue"}})
			got <- reply{answers, err}
		}()
		for start := time.Now(); storedRun(t, s).Status != "Needs you"; time.Sleep(time.Millisecond) {
			if time.Since(start) > 10*time.Second {
				t.Error("nobody was asked")
				break
			}
		}
		return got
	}

	// Without an answer the text stays where the agent asked.
	done := working(t, run{}, func(ctx context.Context, s *Service, req agents.Request, emit func(agents.Event)) {
		emit(agents.Event{Kind: "message", Text: "I look into it."})
		asking, end := context.WithCancel(ctx)
		got := open(asking, s, req)
		emit(agents.Event{Kind: "message", Text: "I took red."})
		if r := storedRun(t, s); r.Status != "Needs you" || len(r.Questions) != 1 || len(r.Messages) != 3 {
			t.Error("the question is gone while the agent works", r.Status, r.Questions, words(r))
		}
		end()
		if r := <-got; !errors.Is(r.err, context.Canceled) {
			t.Error(r)
		}
		if r := storedRun(t, s); r.Status != "Running" || len(r.Questions) != 0 {
			t.Error(r.Status, r.Questions)
		}
	})
	if got := words(done); !slices.Equal(got, []string{"You: Fix it", "codex: I look into it.", "codex: Which color?\n- Red\n- Blue", "codex: I took red."}) {
		t.Fatalf("%q", got)
	}

	// An open question blocks delivery until it closes, even if the listener
	// already consumed the notification for the queued message.
	done = working(t, run{}, func(ctx context.Context, s *Service, req agents.Request, _ func(agents.Event)) {
		asking, end := context.WithCancel(ctx)
		got := open(asking, s, req)
		if _, err := s.queue(ctx, command{ID: "run", Revision: storedRun(t, s).Revision, Queue: true, Text: "Also test it"}); err != nil {
			t.Fatal(err)
		}
		waiting, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
		defer cancel()
		if text, _, err := req.Next(waiting); text != "" || !errors.Is(err, context.DeadlineExceeded) {
			t.Error(text, err)
		}
		end()
		<-got
		select {
		case <-s.turns["run"].wake:
		case <-time.After(time.Second):
			t.Error("closing the question did not wake the listener")
		}
		waiting, stop := context.WithTimeout(ctx, time.Second)
		defer stop()
		if text, _, err := req.Next(waiting); text != "Also test it" || err != nil {
			t.Error(text, err)
		}
	})
	if len(done.Queued) != 0 || done.Messages[len(done.Messages)-1].Text != "Also test it" {
		t.Fatal(done.Queued, words(done))
	}

	// What the agent did before it asked leads to the question, and the rest to its next words.
	for _, more := range []bool{true, false} {
		done = working(t, run{}, func(ctx context.Context, s *Service, req agents.Request, emit func(agents.Event)) {
			read := func(name string) { emit(agents.Event{Kind: "step", Step: &agents.Step{Kind: "read", Name: name}}) }
			read("a.ts")
			read("b.ts")
			asking, end := context.WithCancel(ctx)
			got := open(asking, s, req)
			if more {
				read("c.ts")
				emit(agents.Event{Kind: "message", Text: "I took red."})
			}
			end()
			<-got
		})
		want := []string{"You: Fix it", "codex: Which color?\n- Red\n- Blue", "codex: I took red."}
		if !more {
			want = want[:2]
		}
		if got := words(done); !slices.Equal(got, want) || len(done.Messages[1].Steps) != 2 || more && (len(done.Messages[2].Steps) != 1 || done.Messages[2].Steps[0].Name != "c.ts") {
			t.Fatalf("%q %v", got, done.Messages)
		}
	}

	// An answer that comes as the turn ends still counts.
	done = working(t, run{}, func(ctx context.Context, s *Service, req agents.Request, _ func(agents.Event)) {
		for range 20 {
			asking, end := context.WithCancel(ctx)
			got := open(asking, s, req)
			r := storedRun(t, s)
			if _, err := s.control(t.Context(), "run.answer", encodeRun(t, command{ID: "run", Revision: r.Revision, Answers: map[string]string{r.Questions[0].ID: "(Recommended) Blue"}})); err != nil {
				t.Error(err)
			}
			end()
			if r := <-got; r.err != nil || r.answers["0"] != "(Recommended) Blue" {
				t.Error("lost an answer", r)
			}
		}
	})
	if got := words(done); len(got) != 41 || got[39] != "codex: Which color?" || got[40] != "You: Blue" {
		t.Fatalf("%q", got)
	}
}

func TestAWaitingAgentGetsTheNextMessage(t *testing.T) {
	send := func(s *Service, text string) {
		t.Helper()
		if _, err := s.control(t.Context(), "run.send", encodeRun(t, command{ID: "run", Revision: storedRun(t, s).Revision, Queue: true, Text: text})); err != nil {
			t.Error(err)
		}
	}
	done := working(t, run{}, func(ctx context.Context, s *Service, req agents.Request, _ func(agents.Event)) {
		send(s, "Sent before")
		if text, _, err := req.Next(ctx); err != nil || text != "Sent before" {
			t.Error(text, err)
		}
		time.AfterFunc(20*time.Millisecond, func() { send(s, "Take the second") })
		if text, _, err := req.Next(ctx); err != nil || text != "Take the second" {
			t.Error(text, err)
		}
		if r := storedRun(t, s); r.Status != "Running" || len(r.Queued) != 0 {
			t.Error(r.Status, r.Queued)
		}
	})
	if got := words(done); !slices.Equal(got, []string{"You: Fix it", "You: Sent before", "You: Take the second"}) {
		t.Fatalf("%q", got)
	}
	// A message for another agent, or for the time after a test, waits for the end of the turn.
	for name, r := range map[string]run{
		"another agent": {summary: summary{Next: &choice{Agent: "cursor"}}, NextBinding: "cursor account"},
		"a test":        {Tests: map[string]*test{onDev: {tested: tested{State: running, Checks: []check{{Title: "Open the shop"}}}}}},
	} {
		working(t, r, func(ctx context.Context, s *Service, req agents.Request, _ func(agents.Event)) {
			send(s, "Later")
			waiting, end := context.WithTimeout(ctx, 30*time.Millisecond)
			defer end()
			if text, _, err := req.Next(waiting); text != "" || !errors.Is(err, context.DeadlineExceeded) {
				t.Error(name, text, err)
			}
			if r := storedRun(t, s); len(r.Queued) != 1 || len(r.Messages) != 1 {
				t.Error(name, r.Queued, words(r))
			}
			alterState(t, s, func(st *state) { st.Runs[0].Queued = nil })
		})
	}
}

func TestAnswersCountInCharacters(t *testing.T) {
	s := twoApps(t, run{summary: summary{ID: "run", Agent: "codex", Revision: 5, Status: "Needs you"}, Questions: []agents.Question{{ID: "ask-1", Title: "Why?"}}})
	replies := make(chan map[string]string, 1)
	s.turns["run"] = &turn{answer: replies}
	for _, tc := range []struct {
		answer string
		want   error
	}{{strings.Repeat("ж", agents.MaxAnswer+1), invalid}, {" \n", invalid}, {strings.Repeat("ж", agents.MaxAnswer), nil}} {
		if _, err := s.control(t.Context(), "run.answer", encodeRun(t, command{ID: "run", Revision: 5, Answers: map[string]string{"ask-1": tc.answer}})); !errors.Is(err, tc.want) {
			t.Error(len(tc.answer), err)
		}
	}
	if got := <-replies; len(got["ask-1"]) != 2*agents.MaxAnswer {
		t.Fatal(len(got["ask-1"]))
	}
}
