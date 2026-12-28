package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// assisted is a run on Assist with a stand-in for every agent. Each turn is played by the
// function that the test gives for it.
type assistedRun struct {
	*worked
	turns []agents.Request
}

func assistedDesk(t *testing.T) *assistedRun {
	t.Helper()
	w := workedRun(t)
	change(t, w.s, func(st *state) {
		st.Connected["cursor"], st.Bindings["cursor"] = true, "cursor account"
		r := st.find("safe123")
		r.Mode, r.Tokens = assistMode, 700
		r.Messages = []message{{Role: "You", Text: "Retry failed jobs", Context: "PAY-1 · Retry\n## Acceptance criteria\n- A failed job runs again.\n- It stops after three times."}, {Role: "codex", Text: "Done."}}
		r.Driven.Going = true
	})
	// The work of these tests starts from main, and only the developer merges there.
	a := newAssistance()
	a.Led, a.Guards = true, a.Guards[1:]
	if err := w.s.DB.Put(assistKey, 0, a); err != nil {
		t.Fatal(err)
	}
	return &assistedRun{worked: w}
}

func accountOf(_ context.Context, id string, _ ...string) agents.App {
	return agents.App{ID: id, Ready: true, Binding: id + " account"}
}

// next lets Assist decide once. The agent does its work in the turn that this starts.
func (d *assistedRun) next(work func(agents.Request, func(agents.Event)) error) bool {
	d.Helper()
	before := len(d.turns)
	d.s.round(d.Context(), accountOf, func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
		d.turns = append(d.turns, req)
		emit(agents.Event{Kind: "session", Session: req.Agent + " " + string(rune('a'+len(d.turns)))})
		return work(req, emit)
	})
	d.s.jobs.Wait()
	return len(d.turns) > before
}

// later lets the time pass that Assist waits for.
func (d *assistedRun) later() {
	d.Helper()
	clear(d.s.driver.later)
	change(d.T, d.s, func(st *state) { st.find("safe123").Driven.After = time.Time{} })
}

// merges does what an agent does in the turn of a merge.
func (d *assistedRun) merges() {
	gitIn(d.T, d.folder, "add", "-A")
	gitIn(d.T, d.folder, "commit", "-q", "-m", "Retry")
	gitIn(d.T, d.root, "merge", "-q", "--ff-only", d.branch)
}

var listedCheck = regexp.MustCompile(`(?m)^- (\d+-\w+): "(.*)"$`)

// reports answers every check of a test. A check whose title has one of these words fails.
func reports(t *testing.T, bad ...string) func(agents.Request, func(agents.Event)) error {
	return func(req agents.Request, _ func(agents.Event)) error {
		for _, c := range listedCheck.FindAllStringSubmatch(req.Prompt, -1) {
			f := agents.Finding{Check: c[1], Text: "As it should be", Passed: true}
			for _, word := range bad {
				if strings.Contains(c[2], word) {
					f.Passed, f.Text = false, "It runs a fourth time"
				}
			}
			if _, err := req.Found(f); err != nil {
				t.Error(c[2], err)
			}
		}
		return nil
	}
}

func (d *assistedRun) last() agents.Request { return d.turns[len(d.turns)-1] }

func (d *assistedRun) edits(text string) func(agents.Request, func(agents.Event)) error {
	return func(agents.Request, func(agents.Event)) error {
		return os.WriteFile(filepath.Join(d.folder, "fixed.txt"), []byte(text), 0600)
	}
}

func TestAssistTakesATaskToItsMerge(t *testing.T) {
	d := assistedDesk(t)
	d.s.review(t.Context(), "review.diff", []byte(`{"id":"safe123"}`))
	// Another agent tests the work, in a session of its own and without a right to edit.
	if !d.next(func(req agents.Request, emit func(agents.Event)) error {
		if !req.Commands() {
			t.Error("the agent that tests cannot run anything")
		}
		return reports(t, "three times")(req, emit)
	}) {
		t.Fatal("no test:", d.run().Driven)
	}
	test := d.last()
	if test.Agent != "cursor" || test.Binding != "cursor account" || test.Session != "" || test.Confirm != nil {
		t.Fatal("not a test by somebody else:", test.Agent, test.Session)
	}
	for _, want := range []string{"A failed job runs again", "It stops after three times", noDefect, wholeChecks, agents.ServeTool, "git diff "} {
		if !strings.Contains(test.Prompt, want) {
			t.Error("the prompt lacks", want)
		}
	}
	r := d.run()
	if r.Agent != "codex" || r.Session != "session" || r.Tokens != 700 || r.Lent != nil || r.Status != "In review" || !r.Driven.Going {
		t.Fatalf("the agent of the run lost its place: %s %s %d %s %+v", r.Agent, r.Session, r.Tokens, r.Status, r.Driven)
	}
	if got := r.Tests[onBranch]; got.State != failed || got.Agent != "cursor" {
		t.Fatalf("%+v", got)
	}
	// The one who wrote it repairs what was found.
	if !d.next(d.edits("three\n")) || d.last().Agent != "codex" || d.last().Session != "session" || !strings.Contains(d.last().Prompt, "Fix the problem from the test: It runs a fourth time") {
		t.Fatal("no repair:", d.last().Agent, d.last().Prompt)
	}
	// The repaired work is new work, so it is tested again, and then merged.
	if !d.next(reports(t)) || d.last().Agent != "cursor" {
		t.Fatal("no second test")
	}
	if !d.next(func(agents.Request, func(agents.Event)) error { d.merges(); return nil }) || !strings.HasPrefix(d.last().Prompt, "Merge these changes into ") {
		t.Fatal("no merge:", d.last().Prompt)
	}
	r = d.run()
	if r.Status != "Merged" || r.Driven.Going || r.Driven.Held != "" {
		t.Fatal(r.Status, r.Driven)
	}
	if d.next(reports(t)) {
		t.Fatal("something came after the merge")
	}
	said := 0
	for _, m := range r.Messages {
		if m.Role == "You" && m.Assist {
			said++
		}
	}
	if said != 4 {
		t.Error("messages of Assist:", said)
	}
	if left := r.left(); len(r.Left) != 2 || left["codex"] != 0 {
		t.Error("the sessions of the tests are not known:", r.Left, left)
	}
}

func TestAssistLeavesToTheDeveloperWhatTheyKeep(t *testing.T) {
	d := assistedDesk(t)
	if err := os.MkdirAll(filepath.Join(d.folder, "migrations"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.folder, "migrations", "12.sql"), []byte("select 1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if !d.next(reports(t)) || d.next(reports(t)) {
		t.Fatal("one test and nothing else was due")
	}
	r := d.run()
	if r.Driven.Going || !strings.Contains(r.Driven.Held, "the database schema") || r.Status != "In review" {
		t.Fatal(r.Driven, r.Status)
	}
	if line := r.assisted(); line == nil || line.Held == "" || !line.Yours {
		t.Error("the window does not hear why")
	}
	// Their own words begin the way again.
	if err := d.give("run.send", map[string]any{"text": "Keep the migration"}, func(agents.Request) {}); err != nil {
		t.Fatal(err)
	}
	if r = d.run(); r.Driven.Turns != 0 || !r.Driven.Going {
		t.Error(r.Driven)
	}
}

// A turn that ends with an error is tried again after a while, by another agent when it was a test.
func TestAssistWaitsAfterAnError(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	wrong := func(agents.Request, func(agents.Event)) error { return errors.New("offline") }
	if !d.next(wrong) || d.last().Agent != "cursor" {
		t.Fatal("no test")
	}
	r := d.run()
	if r.Agent != "codex" || r.Status != "In review" || !r.Driven.Going || !strings.Contains(r.Driven.Waits, "stopped with an error") {
		t.Fatalf("%s %s %+v", r.Agent, r.Status, r.Driven)
	}
	if d.next(reports(t)) {
		t.Fatal("no pause after an error")
	}
	d.later()
	if !d.next(reports(t)) || d.last().Agent != "codex" || d.last().Session != "" {
		t.Fatal("the other agent did not take over:", d.last().Agent, d.last().Session)
	}
	if r = d.run(); r.Session != "session" || r.Tests[onBranch].State != passed {
		t.Fatal(r.Session, r.Tests[onBranch])
	}
	// Now the merge fails for as long as the app does.
	for i := range assist.MaxRetries + 1 {
		d.later()
		if !d.next(wrong) {
			t.Fatal("not tried again", i, d.run().Driven)
		}
	}
	d.later()
	if d.next(wrong) {
		t.Fatal("tried for ever")
	}
	if r = d.run(); r.Driven.Going || !strings.Contains(r.Driven.Held, "stopped with an error 5 times") {
		t.Fatal(r.Driven)
	}
}

// Whatever the developer does counts more than what Assist was about to do.
func TestTheDeveloperTakesOver(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	// A stop ends the test, gives the run back to its agent, and nothing follows.
	if !d.next(func(agents.Request, func(agents.Event)) error {
		if _, err := d.s.answer("run.stop", command{ID: "safe123", Revision: d.run().Revision}); err != nil {
			t.Error(err)
		}
		return context.Canceled
	}) {
		t.Fatal("no test")
	}
	r := d.run()
	if r.Agent != "codex" || r.Session != "session" || r.Lent != nil || r.Driven.Going || r.Tests[onBranch].State != stopped {
		t.Fatalf("%s %+v %+v", r.Agent, r.Driven, r.Tests[onBranch])
	}
	if d.next(reports(t)) {
		t.Fatal("it went on after a stop")
	}
	// One press lets it go on, and it can be stopped between two steps as well.
	handle := func(method string) error {
		_, err := d.s.Handle(t.Context(), method, encodeRun(t, map[string]any{"id": "safe123", "revision": d.run().Revision}))
		return err
	}
	if err := handle("run.assist"); err != nil || d.run().shown().Status != "Running" {
		t.Fatal(err, d.run().Driven)
	}
	if err := handle("run.stop"); err != nil || d.run().shown().Status != "In review" || d.next(reports(t)) {
		t.Fatal(err, d.run().Driven)
	}
	// Another mode takes the run away from Assist.
	set := func(mode string) {
		t.Helper()
		if _, err := d.s.configure(t.Context(), encodeRun(t, map[string]any{"id": "safe123", "revision": d.run().Revision, "mode": mode}), oneModel("codex account")); err != nil {
			t.Fatal(err)
		}
	}
	set("bypass")
	if err := d.give("run.send", map[string]any{"text": "Go on"}, func(agents.Request) {}); err != nil {
		t.Fatal(err)
	}
	if d.next(reports(t)) || d.run().Driven.Going || handle("run.assist") == nil {
		t.Fatal("Assist goes on without its mode")
	}
	// With the mode, the finished work is tested at once.
	if set(assistMode); !d.next(reports(t)) || d.last().Agent != "cursor" {
		t.Fatal("the mode did not begin with a test")
	}
}

// The words of the developer end a test, and the agent of the run answers them.
func TestWordsOfTheDeveloperEndATest(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	turns := 0
	if !d.next(func(req agents.Request, emit func(agents.Event)) error {
		if turns++; turns > 1 {
			return nil
		}
		raw := encodeRun(t, map[string]any{"id": "safe123", "revision": d.run().Revision, "text": "Keep the old name", "queue": true})
		if _, err := d.s.Handle(t.Context(), "run.send", raw); err != nil {
			t.Error(err)
		}
		return reports(t, "three times")(req, emit)
	}) {
		t.Fatal("no test")
	}
	if len(d.turns) != 2 || d.last().Agent != "codex" || d.last().Session != "session" || !strings.Contains(d.last().Prompt, "Keep the old name") {
		t.Fatalf("%d turns, the last with %s in %q", len(d.turns), d.last().Agent, d.last().Session)
	}
	if r := d.run(); r.Driven.Turns != 0 || !r.Driven.Going || r.Lent != nil {
		t.Fatalf("%+v", r.Driven)
	}
}

// After each end of GateRook in the middle of a turn, the way goes on with the same step.
func TestAssistGoesOnAfterARestart(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	cut := func(work func(agents.Request, func(agents.Event)) error) agents.Request {
		t.Helper()
		var during state
		if !d.next(func(req agents.Request, emit func(agents.Event)) error {
			st, _, err := d.s.read()
			if err != nil {
				t.Error(err)
			}
			during = *st
			return errors.New("the core ended")
		}) {
			t.Fatal("nothing began:", d.run().Driven)
		}
		interrupted := d.last()
		_, n, err := d.s.read()
		if err != nil {
			t.Fatal(err)
		}
		if err := d.s.DB.Put("state", n, during); err != nil {
			t.Fatal(err)
		}
		if err := d.s.Recover(); err != nil {
			t.Fatal(err)
		}
		if r := d.run(); r.Agent != "codex" || r.Lent != nil || !r.Driven.Going {
			t.Fatalf("after a restart: %s %+v", r.Agent, r.Driven)
		}
		if !d.next(work) {
			t.Fatal("nothing went on:", d.run().Driven)
		}
		return interrupted
	}
	if cut(reports(t, "three times")); d.last().Agent != "codex" && d.last().Agent != "cursor" || !strings.Contains(d.last().Prompt, wholeChecks) {
		t.Fatal("the test was not made again")
	}
	if cut(d.edits("three\n")); d.last().Agent != "codex" || !strings.HasPrefix(d.last().Prompt, goOn) {
		t.Fatal("the repair did not go on:", d.last().Prompt)
	}
	if !d.next(reports(t)) {
		t.Fatal("no test of the repaired work")
	}
	if cut(func(agents.Request, func(agents.Event)) error { d.merges(); return nil }); d.run().Status != "Merged" || d.run().Driven.Going {
		t.Fatal(d.run().Status, d.run().Driven)
	}
}

// The loop needs nobody to wake it between two steps.
func TestTheLoopFinishesATask(t *testing.T) {
	gittest.Full(t)
	d := assistedDesk(t)
	ctx, cancel := context.WithCancel(t.Context())
	over, tests := make(chan struct{}), 0
	go func() {
		defer close(over)
		d.s.drive(ctx, accountOf, func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
			switch {
			case strings.Contains(req.Prompt, wholeChecks):
				if tests++; tests == 1 {
					return reports(t, "three times")(req, emit)
				}
				return reports(t)(req, emit)
			case strings.Contains(req.Prompt, "Fix the problem"):
				return d.edits("three\n")(req, emit)
			}
			d.merges()
			return nil
		})
	}()
	for deadline := time.Now().Add(30 * time.Second); d.run().Status != "Merged"; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Error("not merged:", d.run().Status, d.run().Driven)
			break
		}
	}
	cancel()
	<-over
	d.s.jobs.Wait()
	if tests != 2 {
		t.Error("tests:", tests)
	}
}

func TestWhoTestsTheWorkOfAnother(t *testing.T) {
	s := twoApps(t, run{summary: summary{ID: "run", Agent: "codex", Model: "gpt"}, Binding: "codex account"})
	st, _, _ := s.read()
	names := func() string {
		t.Helper()
		list, err := s.testers(st, st.find("run"))
		var away postponed
		if errors.As(err, &away) {
			return away.why
		}
		text := ""
		for _, l := range list {
			text += l.Agent + " " + l.Model + " " + l.binding + ";"
		}
		return text
	}
	if got := names(); got != "cursor  cursor account;codex gpt codex account;" {
		t.Error(got)
	}
	st.Connected["cursor"] = false
	if got := names(); got != "codex gpt codex account;" {
		t.Error(got)
	}
	// Whoever the developer has chosen tests alone, and nobody takes the place without a word.
	allowed(t, s, func(a *assistance) { a.Tester = choice{Agent: "cursor", Model: "large"} })
	if got := names(); got != "Cursor is not connected, and you chose it for tests in Settings." {
		t.Error(got)
	}
	st.Connected["cursor"] = true
	if got := names(); got != "cursor large cursor account;" {
		t.Error(got)
	}
	allowed(t, s, func(a *assistance) { a.Tester = choice{Agent: "codex", Model: "small"} })
	if got := names(); got != "codex small codex account;" {
		t.Error(got)
	}
}

// Without a choice, Assist goes on with the app that the developer used last.
func TestWhoDoesTheTasksOfAssist(t *testing.T) {
	s := twoApps(t, run{summary: summary{ID: "run", Agent: "codex", Model: "gpt", Effort: "high"}, Binding: "codex account"})
	st, _, _ := s.read()
	works := func() string {
		c, binding, err := s.worker(st)
		var away postponed
		if errors.As(err, &away) {
			return away.why
		}
		return c.Agent + " " + c.Model + " " + c.Effort + " " + binding
	}
	if got := works(); got != "codex gpt high codex account" {
		t.Error(got)
	}
	allowed(t, s, func(a *assistance) { a.Worker = choice{Agent: "cursor", Model: "large", Effort: "low"} })
	if got := works(); got != "cursor large low cursor account" {
		t.Error(got)
	}
	st.Connected["cursor"] = false
	if got := works(); got != "Cursor is not connected, and you chose it for new tasks in Settings." {
		t.Error(got)
	}
	// The one who works in its own conversations is the tester, or else the same one.
	a, _, _ := s.assistance()
	if _, _, err := s.helper(st, a); err == nil {
		t.Error("another app looks around")
	}
	a.Tester = choice{Agent: "codex"}
	if c, _, err := s.helper(st, a); err != nil || c.Agent != "codex" {
		t.Error(c, err)
	}
}

// What users get belongs to the developer, whatever the work changes.
func TestOnlyTheDeveloperMergesIntoMain(t *testing.T) {
	d := assistedDesk(t)
	allowed(t, d.s, func(a *assistance) { a.Level, a.Guards = assist.Autopilot, assist.Usual(assist.Autopilot) })
	if !d.next(reports(t)) || d.next(reports(t)) {
		t.Fatal("one test and nothing else was due")
	}
	if r := d.run(); r.Checkouts[0].Base != "main" || r.Driven.Going || !r.Driven.Yours || r.Driven.Held != "The test passed. Only you merge into main." {
		t.Fatalf("%+v", r.Driven)
	}
}

// The developer merges what Assist leaves to them. Nobody tells the agent to wait then, and a
// merge shows only while there is one.
func TestTheDeveloperMergesForAssist(t *testing.T) {
	d := assistedDesk(t)
	allowed(t, d.s, func(a *assistance) { a.Level, a.Guards = assist.Autopilot, assist.Usual(assist.Autopilot) })
	if !d.next(reports(t)) || d.next(reports(t)) || !d.run().Driven.Yours {
		t.Fatalf("%+v", d.run().Driven)
	}
	const waits = "do not commit, merge or push before GateRook asks for it"
	asks := func(method string, input map[string]any, merges bool) {
		t.Helper()
		input["revision"] = d.run().Revision
		if err := d.give(method, input, func(req agents.Request) {
			if r := d.run(); strings.Contains(req.Prompt, waits) == merges || r.assisted().Merging != merges || r.Driven.Yours {
				t.Errorf("%s: %+v\n%s", method, r.Driven, req.Prompt)
			}
		}); err != nil {
			t.Fatal(method, err)
		}
	}
	change(t, d.s, func(st *state) { st.Drafts["safe123"] = draft{Text: "Take a shorter pause", Revision: 3} })
	asks("run.send", map[string]any{"text": "Take a shorter pause", "draftID": "safe123", "draftRevision": 3}, false)
	asks("run.merge", map[string]any{"targets": map[string]string{"one": "main"}}, true)
	// The agent has not merged, so another one tests what there is now.
	if r := d.run(); r.Status == "Merged" || r.assisted().Merging || !r.Driven.Going {
		t.Fatalf("%s %+v", r.Status, r.Driven)
	}
	// Without Assist, what the developer has asked for goes on, with nothing after it.
	if err := d.give("run.merge", map[string]any{"targets": map[string]string{"one": "main"}, "revision": d.run().Revision}, func(agents.Request) {
		d.s.mu.Lock()
		defer d.s.mu.Unlock()
		if err := d.s.restAssist(); err != nil {
			t.Error(err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if r := d.run(); r.Status != "In review" || r.Driven.Going || r.Driven.Held != turnedOff {
		t.Errorf("%s %+v", r.Status, r.Driven)
	}
}

// Settings from before the guard for main keep what the developer had chosen. On Autopilot nobody
// had chosen the usual ones.
func TestEarlierSettingsLearnAboutMain(t *testing.T) {
	old := assist.Known()[1:]
	for name, c := range map[string]struct {
		level       assist.Level
		guards, now []string
	}{
		"untouched on Autopilot": {assist.Autopilot, old, []string{assist.Main}},
		"chosen on Autopilot":    {assist.Autopilot, []string{"payments"}, []string{assist.Main, "payments"}},
		"none on Autopilot":      {assist.Autopilot, []string{}, []string{assist.Main}},
		"at another level":       {assist.Merging, old, assist.Known()},
	} {
		s := runWorkspace(t)
		if err := s.DB.Put(assistKey, 0, map[string]any{"ready": true, "on": true, "level": c.level, "guards": c.guards}); err != nil {
			t.Fatal(err)
		}
		if a, _, err := s.assistance(); err != nil || !slices.Equal(a.Guards, c.now) {
			t.Error(name, a.Guards, err)
		}
		// Once they have decided about it, that counts.
		allowed(t, s, func(a *assistance) { a.Guards = []string{"access"} })
		if a, _, err := s.assistance(); err != nil || !slices.Equal(a.Guards, []string{"access"}) {
			t.Error(name, a.Guards, err)
		}
	}
}

// A picture of the seat has every field that a session needs. A new one that is forgotten here
// would leave the run with what the agent of the test has used.
func TestALentSeatComesBackWhole(t *testing.T) {
	r := run{Binding: "codex account", Session: "own", Reports: true, Helped: agents.Tokens{Total: 3}, Past: []amount{{Tokens: 1}},
		summary: summary{Agent: "codex", Model: "gpt", Effort: "high", Fast: true, Tokens: 9, Counts: &counts{Input: 9}, Usage: &usage{ContextLeft: 1}, Previous: &reading{Model: "old"}}}
	before := r
	r.lend(choice{Agent: "cursor"}, "cursor account")
	if r.Agent != "cursor" || r.Session != "" || r.Tokens != 0 || r.Usage != nil || len(r.Left) != 0 || len(r.Parts) != 0 {
		t.Fatalf("%+v", r)
	}
	if c, binding := r.next(); c.Agent != "codex" || binding != "codex account" {
		t.Error("the choice for later is that of the agent that sits in")
	}
	r.pick(choice{"codex", "gpt-new", "high", true, false}, "codex account")
	r.Session, r.Tokens = "test", 5
	r.giveBack()
	if len(r.Left) != 1 || len(r.Parts) != 1 || r.Model != "gpt-new" {
		t.Fatalf("%+v %+v %s", r.Left, r.Parts, r.Model)
	}
	r.Left, r.Parts, r.Model = nil, nil, "gpt"
	if a, b := encodeRun(t, before), encodeRun(t, r); string(a) != string(b) {
		t.Errorf("\n%s\n%s", a, b)
	}
}

func TestAssistDecidesNothingForOtherModes(t *testing.T) {
	r := run{summary: summary{Mode: "bypass", Status: "In review", Checkouts: []checkout{{ID: "api"}}}}
	if r.goesOn(false, false, time.Now()); r.Driven.Going || r.assisted() != nil {
		t.Error("another mode")
	}
	r.Mode = assistMode
	for status, want := range map[string]bool{"In review": true, "Failed": true, "Interrupted": true, "Needs you": false, "Merged": false} {
		r.Status = status
		if r.goesOn(false, false, time.Now()); r.Driven.Going != want {
			t.Error(status, r.Driven.Going)
		}
		if r.goesOn(true, false, time.Now()); r.Driven.Going {
			t.Error("a stop does not count", status)
		}
	}
	if got := assist.Known(); len(got) != len(assist.Guards) {
		t.Error(got)
	}
}

func TestAnAppOpensForTheDeveloperAlone(t *testing.T) {
	d := assistedDesk(t)
	for name, c := range map[string]struct {
		last  message
		opens int64
	}{
		"the developer writes": {message{Role: "You", Text: "Go on."}, 1},
		"Assist goes on":       {message{Role: "You", Text: "Test these changes.", Assist: true}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			r := run{summary: summary{ID: "alone", Agent: "cursor"}, Messages: []message{{Role: "You", Text: "Fix it."}, {Role: "Cursor", Text: "Fixed."}, c.last}}
			before := desktops.Load()
			ctx, cancel := context.WithCancel(t.Context())
			d.s.jobs.Add(1)
			d.s.work(ctx, r, &turn{cancel: cancel, wake: make(chan struct{}, 1)}, "", func(context.Context, agents.Request, func(agents.Event)) error { return nil })
			if n := desktops.Load() - before; n != c.opens {
				t.Error("opened", n)
			}
		})
	}
}
