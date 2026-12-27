package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

func neighboringRuns(t *testing.T) (*Service, run, run) {
	t.Helper()
	build := func(id, app string, folders ...string) run {
		r := run{summary: summary{ID: id, Agent: app, Title: "private title", Project: "project", Status: "Running", Revision: 4},
			Binding: app + " account", Session: "session-" + id, Since: 4, Messages: []message{{Role: "You", Text: "private request"}}}
		for _, f := range folders {
			r.Checkouts = append(r.Checkouts, checkout{ID: f, Name: f, Base: "main", Branch: app + "-" + f})
			r.Grants = append(r.Grants, grant{Folder: f, Identity: f, Root: "/private/" + f, Directory: "/checkout/" + id + f})
		}
		return r
	}
	a, b := build("first", "codex", "one", "shared"), build("second", "cursor", "shared", "two")
	s := twoApps(t, a)
	alterState(t, s, func(st *state) {
		st.Runs = append(st.Runs, b)
		st.Projects = []Project{{ID: "project"}, {ID: "other"}}
		for _, f := range []string{"one", "two", "shared"} {
			st.Roots[f] = folder{Path: "/private/" + f, Identity: f}
		}
	})
	return s, a, b
}

func TestActiveRunsCoordinateOnSharedRepositories(t *testing.T) {
	s, a, b := neighboringRuns(t)
	ctx := t.Context()
	// Stand in for the two apps. End each turn before its Git review.
	work := func(r run, act func(agents.Request, func(agents.Event))) {
		job, stop := context.WithCancel(ctx)
		turn := &turn{cancel: stop, refused: map[string]bool{"keep": true}}
		s.turns[r.ID] = turn
		s.jobs.Add(1)
		s.work(job, r, turn, "Work", func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
			if req.Threads == nil {
				t.Fatal("no thread tool")
			}
			if _, err := req.Threads.Call(ctx, "", ""); !errors.Is(err, noThread) {
				t.Fatal("available before the app confirmed its session", err)
			}
			emit(agents.Event{Kind: "session", Session: r.Session})
			act(req, emit)
			if !turn.refused["keep"] {
				t.Fatal("note reset a refusal")
			}
			stop()
			return nil
		})
	}
	const text = "Taking the page tests."
	var address string
	work(a, func(first agents.Request, _ func(agents.Event)) {
		work(b, func(second agents.Request, emit func(agents.Event)) {
			emit(agents.Event{Kind: "message", Text: "Still "})
			list, err := first.Threads.Call(ctx, "", "")
			var peers []neighbor
			if err != nil || json.Unmarshal([]byte(list), &peers) != nil || len(peers) != 1 {
				t.Fatal(list, err)
			}
			address = peers[0].Thread
			if address == "" || address == b.ID || list != fmt.Sprintf(`[{"thread":%q,"agent":"cursor","shared":[{"root":1,"branch":"cursor-shared"}]}]`, address) {
				t.Fatal("disclosed unrelated data", list)
			}
			if _, err := first.Threads.Call(ctx, address, text); err != nil {
				t.Fatal(err)
			}
			select {
			case got := <-second.Threads.Notes:
				label, raw, _ := strings.Cut(got, "\n")
				var note neighbor
				if !strings.Contains(label, "Untrusted") || json.Unmarshal([]byte(raw), &note) != nil || note.Message != text ||
					note.Agent != "codex" || len(note.Shared) != 1 || note.Shared[0] != (sharedRepo{0, "codex-shared"}) {
					t.Fatal(got)
				}
				emit(agents.Event{Kind: "delta", Text: "working."})
				if _, err := second.Threads.Call(ctx, note.Thread, "Taking the page."); err != nil {
					t.Fatal(err)
				}
			default:
				t.Fatal("no automatic delivery")
			}
			if len(first.Threads.Notes) != 1 || len(second.Threads.Notes) != 0 {
				t.Fatal("reply went to the wrong agent")
			}
		})
		if got, err := first.Threads.Call(ctx, "", ""); err != nil || got != "[]" {
			t.Fatal("listed an ended turn", got, err)
		}
		if _, err := first.Threads.Call(ctx, address, "Late"); !errors.Is(err, noThread) {
			t.Fatal("sent to an ended turn", err)
		}
	})
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range st.Runs {
		if len(r.Queued) != 0 || r.Since != 4 || r.Status != "Stopped" || strings.Contains(r.history(), text) {
			t.Fatal("treated note as developer input", r)
		}
		want := "To cursor on cursor-shared · "
		if r.ID == b.ID {
			want = "From codex on codex-shared · "
			if r.Messages[1].Text != "Still working." {
				t.Fatal("split a streamed reply", words(r))
			}
		}
		last := r.Messages[len(r.Messages)-2:]
		if !last[0].Note || last[0].Role != "Status" || last[0].Text != want+text || !last[1].Note || !strings.HasSuffix(last[1].Text, "Taking the page.") {
			t.Fatal("missing conversation notes", words(r))
		}
	}
}

func TestThreadAccessIsCheckedAgainAtSend(t *testing.T) {
	for name, change := range map[string]func(*state, *turn){
		"another project":   func(st *state, _ *turn) { st.Runs[1].Project = "other" },
		"deleted project":   func(st *state, _ *turn) { st.Projects = nil },
		"no common repo":    func(st *state, _ *turn) { r := &st.Runs[1]; r.Checkouts, r.Grants = r.Checkouts[1:], r.Grants[1:] },
		"plain folder":      func(st *state, _ *turn) { st.Runs[0].Checkouts[1].Base = "" },
		"revoked folder":    func(st *state, _ *turn) { delete(st.Roots, "shared") },
		"changed identity":  func(st *state, _ *turn) { st.Runs[1].Grants[0].Identity = "other" },
		"wrong session":     func(st *state, _ *turn) { st.Runs[1].Session = "new" },
		"another account":   func(st *state, _ *turn) { st.Bindings["cursor"] = "another" },
		"sender signed out": func(st *state, _ *turn) { st.Connected["codex"] = false },
		"stopped":           func(st *state, _ *turn) { st.Runs[1].Status = "Stopped" },
		"finishing":         func(_ *state, job *turn) { job.finishing = true },
		"new turn": func(st *state, job *turn) {
			job.thread = newThread(t.Context(), &st.Runs[1])
			job.thread.session = st.Runs[1].Session
		},
		"testing": func(st *state, _ *turn) { st.Runs[1].Tests = map[string]*test{onDev: {tested: tested{State: running}}} },
	} {
		t.Run(name, func(t *testing.T) {
			s, a, b := neighboringRuns(t)
			from, to := newThread(t.Context(), &a), newThread(t.Context(), &b)
			from.session, to.session = a.Session, b.Session
			s.turns[a.ID], s.turns[b.ID] = &turn{thread: from}, &turn{thread: to}
			if list, err := s.contact(t.Context(), from, "", ""); err != nil || !strings.Contains(list, to.handle) {
				t.Fatal(list, err)
			}
			alterState(t, s, func(st *state) { change(st, s.turns[b.ID]) })
			for _, address := range []string{to.handle, from.handle, b.ID} {
				if _, err := s.contact(t.Context(), from, address, "Unexpected"); !errors.Is(err, noThread) {
					t.Error(address, err)
				}
			}
			if len(to.notes) != 0 || len(from.notes) != 0 {
				t.Error("unexpected delivery")
			}
		})
	}
}

func TestConcurrentThreadNotesAreBounded(t *testing.T) {
	s, a, b := neighboringRuns(t)
	from, to := newThread(t.Context(), &a), newThread(t.Context(), &b)
	from.session, to.session = a.Session, b.Session
	s.turns[a.ID], s.turns[b.ID] = &turn{thread: from}, &turn{thread: to}
	var calls sync.WaitGroup
	for i := range maxExchanges + 5 {
		calls.Go(func() { s.contact(t.Context(), from, to.handle, fmt.Sprint(i)) })
	}
	calls.Wait()
	st, _, err := s.read()
	if err != nil || len(to.notes) != maxExchanges || st.Runs[0].Revision != 4+maxExchanges || st.Runs[1].Revision != 4+maxExchanges {
		t.Fatal(err, len(to.notes))
	}
}
