package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// allowed changes the settings of Assist the way the window does after the consent.
func allowed(t *testing.T, s *Service, edit func(*assistance)) assistView {
	t.Helper()
	a, _, err := s.assistance()
	if err != nil {
		t.Fatal(err)
	}
	a.Ready, a.On = true, true
	edit(&a)
	raw, _ := json.Marshal(a)
	v, err := s.Handle(t.Context(), "assist.save", raw)
	if err != nil {
		t.Fatal(err)
	}
	return v.(assistView)
}

func TestWhatTheDeveloperDecidesAboutAssist(t *testing.T) {
	s := runWorkspace(t)
	change(t, s, func(st *state) { st.Projects = []Project{{ID: "shop", Name: "Shop"}, {ID: "docs", Name: "Docs"}} })
	get := func() assistView {
		t.Helper()
		v, err := s.Handle(t.Context(), "assist.get", []byte(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		return v.(assistView)
	}
	first := get()
	if first.On || first.Ready || first.Level != assist.Review || len(first.Guards) != len(assist.Guards) || first.Source != trackers.QueueMine {
		t.Fatalf("%+v", first)
	}
	// Without Assist, a mode that was chosen for one task keeps its own promise.
	r := &run{summary: summary{Project: "shop"}}
	if !s.merges(r) || s.kept() != 0 {
		t.Error("a single task needs no Assist")
	}
	version := s.pilot.version
	allowed(t, s, func(a *assistance) {
		a.Level = assist.Merging
		a.Projects = map[string]assistedProject{"shop": {Level: assist.Review, Tests: "npm test"}, "docs": {}, "gone": {Level: assist.Review}}
	})
	if now := get(); len(now.Projects) != 1 || now.Revision == first.Revision || s.pilot.version == version {
		t.Errorf("%+v", now)
	}
	if s.merges(r) || !s.merges(&run{summary: summary{Project: "docs"}}) || s.kept() != 25 || !strings.Contains(s.guide("shop"), "npm test") || s.guide("docs") != "" {
		t.Error("the level of a project does not count")
	}
	raw, _ := json.Marshal(first.assistance)
	if _, err := s.Handle(t.Context(), "assist.save", raw); err != stale {
		t.Error("an old window changed the settings", err)
	}
	for name, edit := range map[string]func(*assistance){
		"an unknown level":             func(a *assistance) { a.Level = "release" },
		"an unknown level of one":      func(a *assistance) { a.Projects = map[string]assistedProject{"shop": {Level: "all"}} },
		"on without the first answers": func(a *assistance) { a.Ready, a.On = false, true },
		"too many tasks":               func(a *assistance) { a.Slots = 9 },
		"an unknown source":            func(a *assistance) { a.Source = "everything" },
		"an unknown guard":             func(a *assistance) { a.Guards = []string{"payments", "nothing"} },
		"a kind twice":                 func(a *assistance) { a.Kinds = []string{assist.Slow, assist.Slow} },
		"an unknown app":               func(a *assistance) { a.Tester.Agent = "sh" },
		"an unknown app for tasks":     func(a *assistance) { a.Worker.Agent = "sh" },
		"a model of no app":            func(a *assistance) { a.Worker.Model = "gpt" },
		"the whole plan":               func(a *assistance) { a.Keep = 100 },
	} {
		a, _, _ := s.assistance()
		edit(&a)
		raw, _ := json.Marshal(a)
		if _, err := s.Handle(t.Context(), "assist.save", raw); err != invalid {
			t.Error(name, err)
		}
	}
	if _, err := s.Handle(t.Context(), "assist.save", []byte(`{"revision":2,"level":"merge","release":true}`)); err != invalid {
		t.Error("took an unknown setting", err)
	}
}

// waitingTicket is a ticket of Jira in To do.
func waitingTicket(id, key, title, priority string) trackers.Issue {
	return trackers.Issue{ID: id, Source: "jira", Scope: "APP", Key: key, Title: title, Phase: "todo", Status: "To Do", Priority: priority, Assignees: []string{"You"}, Type: "Task",
		Transitions: []trackers.Transition{{Option: trackers.Option{ID: "21", Name: "In Progress"}, Phase: "active"}, {Option: trackers.Option{ID: "31", Name: "In Review"}, Phase: "active"}, {Option: trackers.Option{ID: "41", Name: "Done"}, Phase: "done"}}}
}

func TestTheOrderOfTheQueue(t *testing.T) {
	s := runWorkspace(t)
	change(t, s, func(st *state) {
		st.Projects = []Project{
			{ID: "shop", Name: "Shop", Sources: []string{"jira:APP"}, Keyword: "shop"},
			{ID: "docs", Name: "Docs", Sources: []string{"github:acme/docs"}},
			{ID: "both", Name: "Both", Sources: []string{"jira:APP"}, Keyword: "both"},
		}
		st.Runs = []run{{summary: summary{ID: "old", Ticket: "j.1.4.4"}}}
	})
	if err := s.DB.Put("bindings", 0, []trackers.Binding{{Account: trackers.Account{ID: "j", Provider: "jira"}}, {Account: trackers.Account{ID: "g", Provider: "github"}}, {Account: trackers.Account{ID: "p", Provider: "github", Pending: true}}}); err != nil {
		t.Fatal(err)
	}
	broken := ""
	s.desk.queue = func(_ context.Context, id, which string) ([]trackers.Issue, error) {
		if id == broken {
			return nil, errors.New("UNAVAILABLE")
		}
		if which != trackers.QueueMine {
			t.Error(which)
		}
		if id == "g" {
			return []trackers.Issue{{ID: "g.1.1.1", Source: "github", Scope: "acme/docs", Key: "docs#1", Title: "Explain it", Phase: "todo"}}, nil
		}
		return []trackers.Issue{
			waitingTicket("j.1.1.1", "APP-1", "Pay in the shop", "High"),
			waitingTicket("j.1.2.2", "APP-2", "Nobody's", "High"),
			waitingTicket("j.1.3.3", "APP-3", "Shop and both", "Highest"),
			waitingTicket("j.1.4.4", "APP-4", "Shop again", "Highest"),
			waitingTicket("j.1.5.5", "APP-5", "Colors of the shop", "Low"),
		}, nil
	}
	allowed(t, s, func(a *assistance) { a.Level = assist.Autopilot })
	read := func() []string {
		t.Helper()
		a, _, _ := s.assistance()
		s.readQueue(t.Context(), a)
		var keys []string
		for _, q := range s.pilot.queue {
			key := q.Key
			if q.Kept {
				key = "(" + key + ")"
			}
			keys = append(keys, key)
		}
		return keys
	}
	// Those that belong to no project or to two, and one with a run already, stay out.
	if got := read(); !slices.Equal(got, []string{"APP-1", "docs#1", "APP-5"}) {
		t.Fatal(got)
	}
	place := func(ticket, where string) {
		t.Helper()
		raw, _ := json.Marshal(map[string]string{"ticket": ticket, "place": where})
		if _, err := s.Handle(t.Context(), "assist.take", raw); err != nil {
			t.Fatal(err)
		}
	}
	place("j.1.5.5", "first")
	place("j.1.1.1", "keep")
	if got := read(); !slices.Equal(got, []string{"APP-5", "docs#1", "(APP-1)"}) {
		t.Fatal(got)
	}
	place("j.1.1.1", "let")
	// An account that does not answer keeps the tickets that it had.
	broken = "j"
	if got := read(); len(got) != 3 || got[0] != "APP-5" {
		t.Fatal(got)
	}
	// A project that goes less far keeps its tickets for the developer.
	allowed(t, s, func(a *assistance) {
		a.Projects = map[string]assistedProject{"shop": {Level: assist.Merging}}
	})
	if got := read(); !slices.Equal(got, []string{"docs#1"}) {
		t.Fatal(got)
	}
	if _, err := s.Handle(t.Context(), "assist.take", []byte(`{"ticket":"j.1.1.1","place":"release"}`)); err != invalid {
		t.Error(err)
	}
}

func TestTheBranchOfATask(t *testing.T) {
	i := trackers.Issue{Key: "PAY-318", Title: "Show the customer's refund reason in the admin, also for old refunds and for new ones"}
	if got := branchOf(i, []string{"main"}); got != "update/pay-318-show-the-customers-refund-reason-in-the-admin" || !branchName.MatchString(got) {
		t.Error(got)
	}
	taken := []string{"update/pay-1-a", "update/pay-1-a-2/more"}
	if got := branchOf(trackers.Issue{Key: "acme/PAY-1", Title: "A"}, taken); got != "update/pay-1-a-3" {
		t.Error(got)
	}
	if got := branchOf(trackers.Issue{Key: "#", Title: "\u0422\u0435\u0441\u0442"}, nil); got != "" {
		t.Error(got)
	}
}

func TestWhatHoldsAutopilot(t *testing.T) {
	s := runWorkspace(t)
	at := func(minute int) time.Time { return time.Date(2026, 1, 2, 10, minute, 0, 0, time.UTC) }
	task := func(id, status string, minute int, d driven) run {
		return run{Driven: d, summary: summary{ID: id, Status: status, Mode: assistMode, Taken: true, Updated: at(minute)}}
	}
	lost := driven{Held: "The test still finds a problem after 3 fixes."}
	st := &state{Runs: []run{
		task("a", "In review", 1, lost), task("b", "In review", 2, lost), task("c", "Merged", 3, driven{}), task("d", "In review", 4, lost),
		task("e", "In review", 5, driven{Held: "This changes payments.", Yours: true}), task("f", "Running", 6, driven{}), task("g", "In review", 7, driven{Going: true}),
		{summary: summary{ID: "h", Status: "Needs you"}}, {summary: summary{ID: "i", Status: "In review"}}, {summary: summary{ID: "j", Status: "Needs you", Kind: "round"}},
	}}
	// Four are held, and one of the developer's own asks. Two are at work. The last one that ended only waits for its merge.
	if l, working := s.line(st); l.Waiting != 5 || working != 2 || l.Lost != 0 {
		t.Errorf("%+v %d", l, working)
	}
	st.Runs = append(st.Runs, task("k", "In review", 8, lost), task("l", "Failed", 9, lost), task("m", "In review", 10, lost))
	if l, _ := s.line(st); l.Lost != 3 {
		t.Errorf("%+v", l)
	}
}

// pilotDesk has a project with a real repository and tickets of Jira in To do.
type pilotDesk struct {
	*assistedRun
	mu     sync.Mutex
	issues []trackers.Issue
	moved  []string
	begun  []agents.Request
}

func newPilotDesk(t *testing.T, issues ...trackers.Issue) *pilotDesk {
	t.Helper()
	d := &pilotDesk{assistedRun: assistedDesk(t), issues: issues}
	change(t, d.s, func(st *state) {
		st.Projects = []Project{{ID: "shop", Name: "Shop", Folders: []string{st.Runs[0].Checkouts[0].ID}, Sources: []string{"jira:APP"}}}
		st.Runs[0].Driven, st.Runs[0].Mode = driven{}, "bypass"
	})
	if err := d.s.DB.Put("bindings", 0, []trackers.Binding{{Account: trackers.Account{ID: "j", Provider: "jira"}}}); err != nil {
		t.Fatal(err)
	}
	find := func(id string) *trackers.Issue {
		for i := range d.issues {
			if d.issues[i].ID == id {
				return &d.issues[i]
			}
		}
		return nil
	}
	d.s.desk = ticketDesk{
		queue: func(context.Context, string, string) (list []trackers.Issue, err error) {
			d.mu.Lock()
			defer d.mu.Unlock()
			for _, i := range d.issues {
				if i.Phase == "todo" {
					list = append(list, i)
				}
			}
			return list, nil
		},
		read: func(_ context.Context, id string) (trackers.Issue, error) {
			d.mu.Lock()
			defer d.mu.Unlock()
			if i := find(id); i != nil {
				return *i, nil
			}
			return trackers.Issue{}, denied
		},
		move: func(_ context.Context, id, status string) error {
			d.mu.Lock()
			defer d.mu.Unlock()
			i := find(id)
			if i.Phase, i.Status = "active", status; status == "Done" {
				i.Phase = "done"
			}
			d.moved = append(d.moved, i.Key+" "+status)
			return nil
		},
	}
	return d
}

// takes lets Autopilot look once. Each turn that begins is over at once.
func (d *pilotDesk) takes(play runTurn) {
	d.Helper()
	d.s.pilot.read = time.Time{}
	d.s.takeTasks(d.Context(), accountOf, func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		d.mu.Lock()
		d.begun = append(d.begun, req)
		d.mu.Unlock()
		return play(ctx, req, emit)
	})
}

// tasks are the runs that Autopilot has begun. Their agents hear of it a moment later.
func (d *pilotDesk) tasks() (list []run) {
	d.Helper()
	st, _, err := d.s.read()
	if err != nil {
		d.Fatal(err)
	}
	for _, r := range st.Runs {
		if r.Taken {
			list = append(list, r)
		}
	}
	return list
}

func (d *pilotDesk) hears(turns int) {
	d.Helper()
	for i := 0; ; i++ {
		d.mu.Lock()
		n := len(d.begun)
		d.mu.Unlock()
		if n == turns {
			return
		}
		if i == 1000 {
			d.Fatal("turns:", n)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestAutopilotTakesTwoTicketsAtATime(t *testing.T) {
	gittest.Full(t)
	blockedOne := waitingTicket("j.1.4.4", "APP-4", "Later", "Highest")
	blockedOne.IssueLinks = []trackers.LinkedIssue{{Key: "APP-9", Relationship: "is blocked by", Phase: "active"}}
	d := newPilotDesk(t, blockedOne, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"), waitingTicket("j.1.2.2", "APP-2", "Show it", "Medium"), waitingTicket("j.1.3.3", "APP-3", "Hide it", "Low"))
	ends := make(chan struct{})
	waits := func(ctx context.Context, _ agents.Request, _ func(agents.Event)) error {
		select {
		case <-ends:
		case <-ctx.Done():
		}
		return nil
	}
	// Without its level nothing is taken, whatever stands in To do.
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Merging })
	if d.takes(waits); len(d.tasks()) != 0 || len(d.s.pilot.queue) != 0 {
		t.Fatal("took a ticket below its level")
	}
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
	d.takes(waits)
	tasks := d.tasks()
	if len(tasks) != 2 {
		t.Fatal("tasks:", len(tasks))
	}
	d.hears(2)
	r := tasks[0]
	if r.Title != "APP-1 · Pay twice" || !r.Taken || r.Mode != assistMode || r.Agent != "codex" || r.Branch != "update/app-1-pay-twice" || !r.Messages[0].Assist || r.Messages[0].Text != "Take APP-1 from To do." || tasks[1].Title != "APP-2 · Show it" {
		t.Fatalf("%+v", r.summary)
	}
	d.mu.Lock()
	if !slices.ContainsFunc(d.begun, func(req agents.Request) bool { return strings.Contains(req.Prompt, "nobody has looked at it yet") }) {
		t.Error("the agent does not hear that nobody has read the ticket")
	}
	d.mu.Unlock()
	if !slices.Equal(d.moved, []string{"APP-1 In Progress", "APP-2 In Progress"}) {
		t.Error(d.moved)
	}
	v, _ := d.s.Handle(t.Context(), "assist.get", []byte(`{}`))
	if q := v.(assistView).Queue; len(q) != 2 || q[0].Key != "APP-4" || q[0].Why != "It waits until APP-9 is done." || q[1].Key != "APP-3" || q[1].Why != "" {
		t.Errorf("%+v", q)
	}
	// Both places are taken, so the third one waits.
	if d.takes(waits); len(d.tasks()) != 2 {
		t.Fatal("more than two at a time")
	}
	close(ends)
	d.s.jobs.Wait()
}

// A label that the developer has just given a ticket must not wait for the next look at all of them.
func TestAutopilotLooksSoonAfterAChange(t *testing.T) {
	d := newPilotDesk(t)
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
	looks := func() time.Duration {
		t.Helper()
		return time.Until(d.s.takeTasks(t.Context(), accountOf, nil))
	}
	d.s.pilot.read = time.Time{}
	if in := looks(); in < queuePause/2 || in > queuePause {
		t.Fatal("the next look is in", in)
	}
	for _, method := range []string{"issue.get", "comment.create"} {
		d.s.heard(method, "j.1.1.1", trackers.Issue{ID: "j.1.1.1"}, nil)
	}
	d.s.heard("issue.edit", "j.1.1.1", nil, denied)
	if in := looks(); in < queuePause/2 {
		t.Error("nothing has changed, and the next look is in", in)
	}
	for _, method := range []string{"issue.create", "issue.edit", "issue.transition"} {
		d.s.pilot.read = time.Now()
		d.s.heard(method, "j.1.1.1", trackers.Issue{ID: "j.1.1.1"}, nil)
		if in := looks(); in < 0 || in > searchPause {
			t.Error(method, "the next look is in", in)
		}
	}
}

func TestATaskFollowsItsTicket(t *testing.T) {
	gittest.Full(t)
	for name, c := range map[string]struct {
		change func(*trackers.Issue)
		want   string
	}{
		"closed":              {func(i *trackers.Issue) { i.Phase = "done" }, "APP-1 is closed."},
		"put back":            {func(i *trackers.Issue) { i.Phase = "todo" }, "APP-1 is back in To do."},
		"given to somebody":   {func(i *trackers.Issue) { i.Assignees = []string{"Ann"} }, "not assigned to you any more"},
		"with another text":   {func(i *trackers.Issue) { i.Description = "Acceptance criteria\n- Only once" }, ""},
		"as it was all along": {func(*trackers.Issue) {}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			d := newPilotDesk(t, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"))
			allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
			d.takes(func(_ context.Context, req agents.Request, _ func(agents.Event)) error {
				return os.WriteFile(filepath.Join(req.Directories[0], "pay.txt"), []byte("once\n"), 0600)
			})
			d.s.jobs.Wait()
			c.change(&d.issues[0])
			var prompts []string
			d.s.round(t.Context(), accountOf, func(_ context.Context, req agents.Request, _ func(agents.Event)) error {
				prompts = append(prompts, req.Prompt)
				return nil
			})
			d.s.jobs.Wait()
			r := d.tasks()[0]
			if c.want != "" {
				if len(prompts) != 0 || r.Driven.Going || !strings.Contains(r.Driven.Held, c.want) || !strings.Contains(r.Driven.Held, "stays on its branch") {
					t.Fatalf("%d turns, %+v", len(prompts), r.Driven)
				}
				return
			}
			if len(prompts) != 1 {
				t.Fatalf("%d turns, %+v", len(prompts), r.Driven)
			}
			if name == "as it was all along" {
				if !strings.Contains(prompts[0], wholeChecks) {
					t.Error("no test:", prompts[0])
				}
				return
			}
			if !strings.Contains(prompts[0], "- Only once") || !strings.Contains(prompts[0], "has changed since you read it") || r.Read != ticketText(d.issues[0]) || !strings.Contains(r.brief(), "Only once") {
				t.Errorf("%s %+v", prompts[0], r.Read)
			}
		})
	}
}

func TestAutopilotStopsWhileTooMuchWaits(t *testing.T) {
	gittest.Full(t)
	d := newPilotDesk(t, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"))
	change(t, d.s, func(st *state) {
		for _, id := range []string{"a", "b", "c", "d", "e"} {
			st.Runs = append(st.Runs, run{summary: summary{ID: id, Agent: "codex", Status: "Needs you"}, Requests: nil})
		}
	})
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
	plays := func(context.Context, agents.Request, func(agents.Event)) error { return nil }
	d.takes(plays)
	v, _ := d.s.Handle(t.Context(), "assist.get", []byte(`{}`))
	if view := v.(assistView); len(d.tasks()) != 0 || !strings.Contains(view.Held, "5 things wait for you") || len(view.Queue) != 1 {
		t.Fatalf("%+v", view)
	}
	change(t, d.s, func(st *state) { st.Runs = st.Runs[:len(st.Runs)-1] })
	d.takes(plays)
	d.s.jobs.Wait()
	if v, _ = d.s.Handle(t.Context(), "assist.get", []byte(`{}`)); len(d.tasks()) != 1 || v.(assistView).Held != "" {
		t.Fatalf("%+v", v)
	}
}

func TestOffEndsWhatAssistHasBegun(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Merging })
	if !d.next(func(agents.Request, func(agents.Event)) error {
		allowed(t, d.s, func(a *assistance) { a.On = false })
		return context.Canceled
	}) {
		t.Fatal("no test")
	}
	if r := d.run(); r.Status != "In review" || r.Agent != "codex" || r.Driven.Going || r.Tests[onBranch].State != stopped {
		t.Fatalf("%s %+v %+v", r.Status, r.Driven, r.Tests[onBranch])
	}
	if d.next(reports(t)) {
		t.Fatal("it went on")
	}
}

func TestOffEndsTheTasksOfAutopilotAndNotThoseOfTheDeveloper(t *testing.T) {
	gittest.Full(t)
	d := newPilotDesk(t, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"))
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
	waits := func(ctx context.Context, _ agents.Request, _ func(agents.Event)) error {
		<-ctx.Done()
		return ctx.Err()
	}
	d.takes(waits)
	allowed(t, d.s, func(a *assistance) { a.On = false })
	d.s.jobs.Wait()
	one := d.tasks()[0]
	if one.Status != "Stopped" || one.Driven.Going {
		t.Fatalf("%s %+v", one.Status, one.Driven)
	}
	// They write in it, and turn Assist on and off again. Their own turn goes on.
	allowed(t, d.s, func(*assistance) {})
	ended := make(chan struct{})
	if _, err := d.s.direct(t.Context(), "run.send", encodeRun(t, map[string]any{"id": one.ID, "revision": d.tasks()[0].Revision, "text": "Go on"}), accountOf, func(ctx context.Context, _ agents.Request, _ func(agents.Event)) error {
		<-ended
		return ctx.Err()
	}); err != nil {
		t.Fatal(err)
	}
	allowed(t, d.s, func(a *assistance) { a.On = false })
	close(ended)
	d.s.jobs.Wait()
	if one = d.tasks()[0]; one.Status == "Stopped" || one.Driven.Held != turnedOff {
		t.Fatalf("%s %+v", one.Status, one.Driven)
	}
}

func TestAssistMergesOnlyAsFarAsItsLevel(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Review })
	if !d.next(reports(t)) || d.next(reports(t)) {
		t.Fatal("one test and nothing else was due")
	}
	if r := d.run(); r.Driven.Held != "The test passed. You merge in this project." || !r.Driven.Yours {
		t.Fatalf("%+v", r.Driven)
	}
}

func TestOffCountsAfterATurnOfTheDeveloper(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	change(t, d.s, func(st *state) { st.find("safe123").Driven = driven{} })
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Review })
	asks := func(switches ...bool) {
		t.Helper()
		if err := d.give("run.send", map[string]any{"text": "Go on with it"}, func(agents.Request) {
			for _, on := range switches {
				allowed(t, d.s, func(a *assistance) { a.On = on })
			}
		}); err != nil {
			t.Fatal(err)
		}
	}
	asks(false)
	if r := d.run(); r.Status != "In review" || r.Driven.Going || r.Driven.Held != turnedOff || d.next(reports(t)) {
		t.Fatalf("their turn has to end, and nothing comes after it: %s %+v", r.Status, r.Driven)
	}
	// Off and on again during one turn changes nothing.
	asks(true, false, true)
	if r := d.run(); !r.Driven.Going || r.Driven.Rests {
		t.Fatalf("%+v", r.Driven)
	}
	allowed(t, d.s, func(a *assistance) { a.On = false })
	// The developer can let it finish one task all the same. It goes as far there as they have said.
	goes := func() {
		t.Helper()
		if _, err := d.s.letAssist(encodeRun(t, map[string]any{"id": "safe123", "revision": d.run().Revision, "again": true})); err != nil {
			t.Fatal(err)
		}
	}
	if goes(); !d.next(reports(t)) || d.next(reports(t)) {
		t.Fatal("one test and nothing else was due")
	}
	if r := d.run(); r.Driven.Held != "The test passed. You merge in this project." {
		t.Fatalf("%+v", r.Driven)
	}
	allowed(t, d.s, func(a *assistance) {
		a.On, a.Level, a.Projects = false, assist.Merging, map[string]assistedProject{"project": {Level: assist.Review}}
	})
	if d.s.merges(d.run()) {
		t.Error("the limit of a project ends with Assist")
	}
	// Another test looks at the same work once more, however the last one ended.
	allowed(t, d.s, func(a *assistance) { a.On, a.Projects = false, nil })
	if goes(); !d.next(reports(t)) || d.last().Found == nil {
		t.Fatal("it was merged without the test that the developer has asked for")
	}
	if !d.next(func(agents.Request, func(agents.Event)) error { d.merges(); return nil }) || d.run().Status != "Merged" {
		t.Fatal("not merged at the level Merge:", d.run().Status)
	}
}

// Whatever Assist prepares takes a moment, and the developer can turn it off meanwhile.
func TestNothingBeginsOnceAssistIsOff(t *testing.T) {
	gittest.Full(t)
	for name, begin := range map[string]func(*testing.T, *releaseDesk, inspectApp, runTurn){
		"a ticket": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			d.issues = append(d.issues, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"))
			d.s.takeTasks(t.Context(), inspect, play)
		},
		"its own idea": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			allowed(t, d.s, func(a *assistance) { a.Own = true })
			d.keeps(idea{ID: "a", Project: "shop", Kind: assist.Slow, Title: "Speed it up", Done: []string{"Fast"}, Found: time.Now()})
			d.s.takeTasks(t.Context(), inspect, play)
		},
		"a small fix": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			allowed(t, d.s, func(a *assistance) { a.Times = assist.Asked })
			d.keeps(idea{ID: "a", Project: "shop", Kind: assist.Broken, Title: "Repair it", Done: []string{"It works"}, Small: true, Found: time.Now()})
			d.s.tendRounds(t.Context(), inspect, play)
		},
		"a look around": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			d.s.tendRounds(t.Context(), inspect, play)
		},
		"a release": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			d.s.tendReleases(t.Context(), inspect, play)
		},
		"a repair": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			d.plan.Checks[0].Failed = true
			d.tend()
			d.s.tendReleases(t.Context(), inspect, play)
		},
		"a look at Production": func(t *testing.T, d *releaseDesk, inspect inspectApp, play runTurn) {
			d.tend()
			if err := d.act(map[string]any{"action": "start", "id": d.view().ID}); err != nil {
				t.Fatal(err)
			}
			d.edit(func(rel *release) { rel.Out = time.Now().Add(-firstLook) })
			d.s.tendReleases(t.Context(), inspect, play)
		},
	} {
		t.Run(name, func(t *testing.T) {
			for _, off := range []bool{false, true} {
				d := newReleaseDesk(t)
				begun, was := 0, 0
				begin(t, d, func(ctx context.Context, id string, picked ...string) agents.App {
					if off {
						allowed(t, d.s, func(a *assistance) { a.On = false })
					}
					return accountOf(ctx, id, picked...)
				}, func(context.Context, agents.Request, func(agents.Event)) error {
					d.lock.Lock()
					defer d.lock.Unlock()
					begun++
					return nil
				})
				d.s.jobs.Wait()
				if was = 1; off {
					was = 0
				}
				if begun != was || off && len(d.moved) != 0 {
					t.Errorf("off %v: %d turns began, %q", off, begun, d.moved)
				}
			}
		})
	}
}

func TestATicketThatTheDeveloperHasBegunIsTheirs(t *testing.T) {
	gittest.Full(t)
	d := newPilotDesk(t, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"))
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
	a, _, _ := d.s.assistance()
	d.s.readQueue(t.Context(), a)
	// GitHub has no status for a ticket whose work has begun, and the queue is from a moment ago.
	change(t, d.s, func(st *state) {
		st.Runs = append(st.Runs, run{summary: summary{ID: "mine", Project: "shop", Ticket: "j.1.1.1", Agent: "codex", Status: "In review", Mode: "auto", Updated: time.Now()}})
	})
	d.s.takeTasks(t.Context(), accountOf, func(context.Context, agents.Request, func(agents.Event)) error {
		t.Error("two agents work on one ticket")
		return nil
	})
	d.s.jobs.Wait()
	if len(d.tasks()) != 0 || len(d.s.pilot.queue) != 0 || len(d.moved) != 0 {
		t.Errorf("%+v %+v %q", d.tasks(), d.s.pilot.queue, d.moved)
	}
}

func TestATaskGoesOnOnceLessIsKept(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	allowed(t, d.s, func(a *assistance) { a.Level, a.Keep = assist.Review, 25 })
	d.s.mu.Lock()
	st, _, _ := d.s.read()
	for _, agent := range []string{"codex", "cursor"} {
		d.s.noteLimits(st, agent, agent+" account", agents.Limits{FiveHour: &agents.Limit{Left: 20, Reset: time.Now().Add(4 * time.Hour)}}, time.Now())
	}
	d.s.mu.Unlock()
	if d.next(reports(t)) || d.run().Driven.Waits == "" {
		t.Fatalf("it took what is kept: %+v", d.run().Driven)
	}
	if allowed(t, d.s, func(a *assistance) { a.Keep = 10 }); !d.next(reports(t)) {
		t.Fatalf("it still waits: %+v", d.run().Driven)
	}
}
