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
)

// releaseDesk is a project on Autopilot with one merged task. Its agent answers every
// preparation with the same plan.
type releaseDesk struct {
	*pilotDesk
	plan  agents.ReleasePlan
	steps []string
	// fails names the command that does not go through.
	fails string
	asked []agents.Request
	// sees is what the agent finds on Production.
	sees func(agents.Request)
	lock sync.Mutex
}

func newReleaseDesk(t *testing.T) *releaseDesk {
	t.Helper()
	d := &releaseDesk{pilotDesk: newPilotDesk(t), plan: agents.ReleasePlan{Before: "1.0.0", Version: "1.1.0",
		Changes: []agents.ReleaseChange{{Title: "Retry failed jobs", Ref: "PAY-1"}}, Todo: []agents.ReleaseTodo{{Title: "Set RETRIES", Why: "Dev has it."}},
		Checks: []agents.ReleaseCheck{{Title: "The tests pass", Result: "12 passed"}}, Notes: []string{"Failed jobs run again."},
		Steps: []agents.ReleaseStep{{Title: "Tag it", Command: "git tag v1.1.0"}, {Title: "Deploy it", Command: "deploy v1.1.0"}},
		Back:  []agents.ReleaseStep{{Title: "Deploy 1.0.0", Command: "deploy v1.0.0"}}}}
	d.s.step = func(_ context.Context, private []string, dir, command string) (string, error) {
		d.lock.Lock()
		defer d.lock.Unlock()
		if len(private) == 0 || !strings.HasPrefix(dir, filepath.Join(d.s.Root, "checkouts", "release-")) || gitIn(t, dir, "status", "--porcelain") != "" {
			t.Error("not a clean checkout of its own:", dir)
		}
		d.steps = append(d.steps, command+" at "+gitIn(t, dir, "rev-parse", "HEAD")[:7])
		if command == d.fails {
			return "npm error 403 forbidden\n", errors.New("exit code 1")
		}
		return "", nil
	}
	allowed(t, d.s, func(a *assistance) { a.Level = assist.Autopilot })
	change(t, d.s, func(st *state) {
		r := st.find("safe123")
		r.Project, r.Status, r.Title, r.Updated = "shop", "Merged", "PAY-1 · Retry", time.Now()
	})
	return d
}

func (d *releaseDesk) tend() {
	d.Helper()
	d.s.tendReleases(d.Context(), accountOf, func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
		d.lock.Lock()
		d.asked = append(d.asked, req)
		d.lock.Unlock()
		emit(agents.Event{Kind: "session", Session: "release"})
		if req.Found != nil {
			d.sees(req)
			return nil
		}
		return req.Release(d.plan)
	})
	d.s.jobs.Wait()
}

func (d *releaseDesk) view() releaseView {
	d.Helper()
	v, err := d.s.Handle(d.Context(), "assist.get", []byte(`{}`))
	if err != nil {
		d.Fatal(err)
	}
	list := v.(assistView).Releases
	if len(list) != 1 {
		d.Fatalf("%+v", list)
	}
	return list[0]
}

func (d *releaseDesk) act(input map[string]any) error {
	d.Helper()
	input["project"] = "shop"
	raw, _ := json.Marshal(input)
	_, err := d.s.Handle(d.Context(), "assist.release", raw)
	d.s.jobs.Wait()
	return err
}

func (d *releaseDesk) edit(change func(*release)) {
	d.Helper()
	if err := d.s.amendRelease("shop", d.view().ID, func(rel *release, _ *releases) bool { change(rel); return true }); err != nil {
		d.Fatal(err)
	}
}

func TestAReleaseLeavesWithAPressOnly(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	if v := d.view(); v.State != "" || !slices.Equal(v.Tasks, []string{"safe123"}) || v.Name != "Shop" {
		t.Fatalf("%+v", v)
	}
	head := gitIn(t, d.root, "rev-parse", "main")[:7]
	d.tend()
	v := d.view()
	if v.State != relReady || v.Version != "1.1.0" || len(v.Steps) != 2 || v.Run == "" || len(v.Tasks) != 1 {
		t.Fatalf("%+v", v)
	}
	// The conversation of Assist asks nobody, writes nothing and calls no service of Production.
	req := d.asked[0]
	if req.Confirm != nil || req.Suggest != nil || req.Computer != nil || req.Notice == nil || !strings.Contains(req.Prompt, "You release nothing") || !strings.Contains(req.Prompt, `"PAY-1 · Retry"`) {
		t.Fatal("wrong rights")
	}
	if _, err := req.Ask(t.Context(), []agents.Question{{ID: "a"}}); err == nil {
		t.Error("it asked somebody")
	}
	st, _, _ := d.s.read()
	if r := st.find(v.Run); r.Kind != kindRelease || r.Taken || r.Title != "Release of Shop" {
		t.Fatalf("%+v", r.summary)
	}
	if len(d.steps) != 0 {
		t.Fatal("something was released without a press", d.steps)
	}
	// Nothing is due twice.
	if d.tend(); len(d.asked) != 1 {
		t.Fatal("prepared again without news")
	}
	if err := d.act(map[string]any{"action": "tick", "id": v.ID, "row": 0, "done": true}); err != nil || !slices.Equal(d.view().Ticked, []int{0}) {
		t.Fatal(err, d.view().Ticked)
	}
	for name, input := range map[string]map[string]any{
		"another preparation": {"action": "start", "id": "old"}, "no preparation": {"action": "start"}, "a way back before it": {"action": "back", "id": v.ID}, "an unknown row": {"action": "tick", "id": v.ID, "row": 7},
	} {
		if err := d.act(input); err != stale {
			t.Error(name, err)
		}
	}
	if err := d.act(map[string]any{"action": "start", "id": v.ID}); err != nil {
		t.Fatal(err)
	}
	if v = d.view(); v.State != relOut || v.Out.IsZero() || !slices.Equal(d.steps, []string{"git tag v1.1.0 at " + head, "deploy v1.1.0 at " + head}) {
		t.Fatalf("%+v %q", v, d.steps)
	}
	if left, _ := filepath.Glob(filepath.Join(d.s.Root, "checkouts", "release-*")); len(left) != 0 {
		t.Error("left behind:", left)
	}
	// It is not released twice, and its task waits for no other release.
	if err := d.act(map[string]any{"action": "start", "id": v.ID}); err != stale {
		t.Error(err)
	}
	a, _, _ := d.s.assistance()
	all, _, _ := d.s.releases()
	st, _, _ = d.s.read()
	if tasks, fresh := a.due(st, "shop", all); len(tasks) != 0 || len(fresh) != 0 || all.Last["shop"].Version != "1.1.0" {
		t.Errorf("%v %v %+v", tasks, fresh, all.Last)
	}
}

func TestTheConsentCountsForOneCommit(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	d.tend()
	d.commit(d.root, "later.txt")
	if err := d.act(map[string]any{"action": "start", "id": d.view().ID}); err != stale || len(d.steps) != 0 {
		t.Fatal("released a commit that nobody has checked", err, d.steps)
	}
}

func TestAReleaseThatStopsGoesOnWithTheSameStep(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	d.tend()
	d.fails = "deploy v1.1.0"
	if err := d.act(map[string]any{"action": "start", "id": d.view().ID}); err != nil {
		t.Fatal(err)
	}
	v := d.view()
	if v.State != relStopped || v.Step != 2 || v.Why != "Deploy it did not go through: exit code 1." || !strings.Contains(v.Log, "403 forbidden") {
		t.Fatalf("%+v", v)
	}
	d.fails = ""
	if err := d.act(map[string]any{"action": "start", "id": v.ID}); err != nil || d.view().State != relOut {
		t.Fatal(err, d.view().State)
	}
	if len(d.steps) != 3 || !strings.HasPrefix(d.steps[2], "deploy v1.1.0") {
		t.Fatalf("the tag was made twice: %q", d.steps)
	}
	// A core that ends during a step does not know whether it went through.
	d.edit(func(rel *release) { rel.State, rel.Step = relSending, 2 })
	if err := d.s.Recover(); err != nil {
		t.Fatal(err)
	}
	if v = d.view(); v.State != relStopped || !strings.Contains(v.Why, "GateRook closed during this step") {
		t.Fatalf("%+v", v)
	}
}

func TestAssistWatchesProductionAndNeverActsThere(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	d.tend()
	if err := d.act(map[string]any{"action": "start", "id": d.view().ID}); err != nil {
		t.Fatal(err)
	}
	say := func(results ...string) func(agents.Request) {
		return func(req agents.Request) {
			if !req.ReadOnly || req.Commands != nil || req.Release != nil {
				t.Error("it can change something on Production")
			}
			for i, c := range listedCheck.FindAllStringSubmatch(req.Prompt, -1) {
				if i < len(results) {
					_, _ = req.Found(agents.Finding{Check: c[1], Passed: results[i] == "", Text: cmpOr(results[i], "As before")})
				}
			}
		}
	}
	// A look right after the release says nothing yet.
	if d.tend(); len(d.asked) != 1 {
		t.Fatal("looked too early")
	}
	d.sees = say("Production still runs 1.0.0")
	d.edit(func(rel *release) { rel.Out = time.Now().Add(-firstLook) })
	d.tend()
	d.tend()
	if v := d.view(); v.State != relOut || v.Looks != 1 || len(d.asked) != 2 {
		t.Fatalf("a slow deployment counts as a failure: %+v", v)
	}
	d.sees = say("", "", "4.1% of requests fail, 0.2% before")
	d.edit(func(rel *release) { rel.Out = time.Now().Add(-lastLook) })
	d.tend()
	d.tend()
	v := d.view()
	if v.State != relFailing || v.Why != "4.1% of requests fail, 0.2% before" || len(v.Seen) != 3 || !v.Seen[2].Failed {
		t.Fatalf("%+v", v)
	}
	a, _, _ := d.s.assistance()
	if a.levelOf("shop") != assist.Review {
		t.Error("it goes on merging after errors on Production")
	}
	before := len(d.steps)
	if d.tend(); len(d.steps) != before || len(d.asked) != 3 {
		t.Fatal("it acted by itself")
	}
	if err := d.act(map[string]any{"action": "back", "id": v.ID}); err != nil {
		t.Fatal(err)
	}
	if v = d.view(); v.State != relBack || !strings.HasPrefix(d.steps[len(d.steps)-1], "deploy v1.0.0") {
		t.Fatalf("%+v %q", v, d.steps)
	}
}

func cmpOr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func TestWhatKeepsAReleaseBack(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	// Nobody has written down how it is released, so the developer says it once.
	steps := d.plan.Steps
	d.plan.Steps, d.plan.Question = nil, "How is Shop released?"
	if d.tend(); d.view().State != relAsks {
		t.Fatalf("%+v", d.view())
	}
	d.plan.Steps, d.plan.Question = steps, ""
	if err := d.act(map[string]any{"action": "answer", "text": "A tag starts the deployment."}); err != nil {
		t.Fatal(err)
	}
	if d.tend(); d.view().State != relReady || !strings.Contains(d.asked[1].Prompt, "A tag starts the deployment.") || d.asked[1].Session != "release" {
		t.Fatalf("%+v", d.view())
	}
	// What fails on the merged branch is repaired first, and nothing new begins meanwhile.
	d.plan.Checks[0] = agents.ReleaseCheck{Title: "The tests pass", Result: "2 of 12 failed", Failed: true}
	if err := d.act(map[string]any{"action": "prepare"}); err != nil {
		t.Fatal(err)
	}
	d.tend()
	st, _, _ := d.s.read()
	if l, _ := d.s.line(st); d.view().State != relBroken || l.Failing != "Shop" {
		t.Fatalf("%+v %+v", d.view(), l)
	}
	if err := d.act(map[string]any{"action": "start", "id": d.view().ID}); err != stale {
		t.Error("a release with a failed check can leave", err)
	}
	repairs := 0
	// A task that is at work can repair it as well, so nobody else begins meanwhile.
	change(t, d.s, func(st *state) {
		st.Runs = append(st.Runs, run{summary: summary{ID: "at work", Project: "shop", Mode: assistMode, Status: "Running", Taken: true}})
	})
	d.s.tendReleases(t.Context(), accountOf, func(context.Context, agents.Request, func(agents.Event)) error {
		t.Error("two repairs of the same")
		return nil
	})
	d.s.jobs.Wait()
	change(t, d.s, func(st *state) {
		st.Runs = slices.DeleteFunc(st.Runs, func(r run) bool { return r.ID == "at work" })
	})
	d.s.tendReleases(t.Context(), accountOf, func(_ context.Context, req agents.Request, _ func(agents.Event)) error {
		if repairs++; !strings.Contains(req.Prompt, "Fix what fails on the merged branch: The tests pass: 2 of 12 failed") || !strings.Contains(req.Prompt, "GateRook begins with this by itself, so nobody has looked at it yet.") || !req.Finishes {
			t.Error(req.Prompt)
		}
		return os.WriteFile(filepath.Join(req.Directories[0], "fix"), []byte("fix"), 0600)
	})
	d.s.jobs.Wait()
	st, _, _ = d.s.read()
	if fix := st.find(d.view().Fix); repairs != 1 || fix == nil || !fix.Taken || fix.Mode != assistMode || fix.Title != "Repair Shop: The tests pass" {
		t.Fatal("no repair", repairs, d.view().Fix)
	}
	if d.tend(); len(d.asked) != 3 {
		t.Error("a second repair or preparation began")
	}
}
