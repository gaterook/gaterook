package workspace

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

func TestTheNextStatusOfATicket(t *testing.T) {
	to := func(phase, status string, names ...string) trackers.Issue {
		i := trackers.Issue{Phase: phase, Status: status}
		for _, name := range names {
			at := "active"
			if slices.Contains([]string{"Done", "Closed", "Won't do", "Review passed"}, name) {
				at = "done"
			}
			i.Transitions = append(i.Transitions, trackers.Transition{Option: trackers.Option{ID: name, Name: name}, Phase: at})
		}
		return i
	}
	for name, c := range map[string]struct {
		next  statusFor
		issue trackers.Issue
		want  string
	}{
		"work begins":                      {startsWork, to("todo", "To Do", "Selected", " in progress "), " in progress "},
		"work goes on":                     {startsWork, to("active", "Blocked", "In Progress"), ""},
		"no such status":                   {startsWork, to("todo", "To Do", "Doing"), ""},
		"finished":                         {startsReview, to("active", "In Progress", "Code Review", "In Review", "Done"), "In Review"},
		"finished with another name":       {startsReview, to("active", "in progress", "Review passed", "Code review"), "Code review"},
		"finished from To do":              {startsReview, to("todo", "To Do", "In Review"), "In Review"},
		"the team has moved it on":         {startsReview, to("active", "Ready for QA", "In Review"), ""},
		"closed already":                   {startsReview, to("done", "Done", "In Review"), ""},
		"nobody reviews here":              {startsReview, to("active", "In Progress", "Preview", "Done"), ""},
		"released":                         {closes, to("active", "In Review", "In Progress", "Closed"), "Closed"},
		"released with two ends":           {closes, to("active", "In Review", "Won't do", "Done"), "Done"},
		"released, and nobody knows where": {closes, to("active", "In Review", "Won't do", "Closed"), ""},
		"released and closed before":       {closes, to("done", "Closed", "Done"), ""},
	} {
		got := ""
		if at := c.next(c.issue); at != nil {
			got = at.Name
		}
		if got != c.want {
			t.Errorf("%s: %q", name, got)
		}
	}
}

func TestFinishedWorkGoesToReview(t *testing.T) {
	s := runWorkspace(t)
	task := func(id, mode, status string, d driven) run {
		return run{Driven: d, summary: summary{ID: id, Ticket: "j." + id, Status: status, Mode: mode, Updated: time.Now()}}
	}
	change(t, s, func(st *state) {
		st.Runs = []run{
			task("merged", assistMode, "Merged", driven{Step: assist.Merge}), task("left", assistMode, "In review", driven{Step: assist.Test, Held: "This changes payments.", Yours: true}),
			// The developer has merged it, it waits for them, it is at work, or it is none of Assist's.
			task("own", assistMode, "Merged", driven{}), task("stuck", assistMode, "In review", driven{Held: "The last fixes changed nothing."}),
			task("works", assistMode, "In review", driven{Going: true, Step: assist.Merge}), task("other", "bypass", "Merged", driven{Step: assist.Merge}),
		}
	})
	var moved []string
	broken := errors.New("UNAVAILABLE")
	s.desk = ticketDesk{
		read: func(_ context.Context, id string) (trackers.Issue, error) {
			i := waitingTicket(id, id, id, "")
			i.Phase, i.Status = "active", "In Progress"
			return i, nil
		},
		move: func(_ context.Context, id, status string) error {
			if broken != nil {
				return broken
			}
			moved = append(moved, id+" "+status)
			return nil
		},
	}
	// A ticket system that does not answer is asked again, but not for ever.
	for i := range maxMoves + 2 {
		if next := s.tellReviews(t.Context()); next.IsZero() != (i >= maxMoves) {
			t.Fatal("look", i, next)
		}
	}
	clear(s.pilot.refused)
	broken = nil
	version := s.pilot.version
	s.tellReviews(t.Context())
	if s.tellReviews(t.Context()); !slices.Equal(moved, []string{"j.merged In Review", "j.left In Review"}) || s.pilot.version == version {
		t.Fatal(moved)
	}
	v, err := s.Handle(t.Context(), "assist.get", []byte(`{}`))
	if err != nil || !slices.Equal(v.(assistView).Moved, []movedTicket{{"j.merged", "In Review"}, {"j.left", "In Review"}}) {
		t.Errorf("%v %+v", err, v)
	}
}

func TestAssistMergesOneTaskAtATime(t *testing.T) {
	s := runWorkspace(t)
	task := func(id, folder, base string, step assist.Step) run {
		return run{Driven: driven{Step: step}, summary: summary{ID: id, Checkouts: []checkout{{ID: folder, Base: base}}}}
	}
	st := &state{Runs: []run{task("a", "web", "main", assist.Merge), task("b", "web", "main", assist.Test), task("c", "web", "", assist.Merge)}}
	r := st.find("b")
	main := map[string]string{"web": "main"}
	if s.merging(st, r, main) {
		t.Error("nobody works, and it waits")
	}
	for _, id := range []string{"a", "b", "c"} {
		s.turns[id] = &turn{}
	}
	if !s.merging(st, r, main) {
		t.Error("two agents move the same branch")
	}
	for name, targets := range map[string]map[string]string{"another branch": {"web": "release"}, "another repository": {"api": "main"}} {
		if s.merging(st, r, targets) {
			t.Error(name)
		}
	}
	clear(s.turns)
}

func TestAReleaseClosesItsTickets(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	done, open := waitingTicket("j.1.1.1", "APP-1", "Retry", "High"), waitingTicket("j.1.2.2", "APP-2", "Later", "Low")
	done.Phase, done.Status, open.Phase = "active", "In Review", "active"
	d.issues = []trackers.Issue{done, open}
	change(t, d.s, func(st *state) { st.find("safe123").Ticket = done.ID })
	d.tend()
	v := d.view()
	if !slices.Equal(v.Tickets, []string{done.ID}) || len(d.moved) != 0 {
		t.Fatalf("%+v %v", v, d.moved)
	}
	d.fails = "deploy v1.1.0"
	if err := d.act(map[string]any{"action": "start", "id": v.ID}); err != nil || len(d.moved) != 0 {
		t.Fatal("closed a ticket whose release did not go through", err, d.moved)
	}
	d.fails = ""
	if err := d.act(map[string]any{"action": "start", "id": v.ID}); err != nil || !slices.Equal(d.moved, []string{"APP-1 Done"}) {
		t.Fatal(err, d.moved)
	}
	// The way back closes and opens nothing.
	if err := d.act(map[string]any{"action": "back", "id": v.ID}); err != nil || len(d.moved) != 1 {
		t.Fatal(err, d.moved)
	}
}
