package workspace

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestTheSizeOfAChange(t *testing.T) {
	patch := "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n same\n-old\n+new\n+--- more\n" +
		"diff --git a/b b/b\nnew file mode 100644\n--- /dev/null\n+++ b/b\n@@ -0,0 +1 @@\n+one\n"
	if files, added, removed := counted(patch); files != 2 || added != 3 || removed != 1 {
		t.Fatal(files, added, removed)
	}
}

// The lists learn about a merge although nobody opens the run.
func TestASurveyFindsWhatHappenedOutside(t *testing.T) {
	p := publishedRun(t)
	branch, worktree := p.run.Checkouts[0].Branch, p.run.directories()[0]
	survey := func(changed bool) *standing {
		t.Helper()
		p.s.surveyed = time.Time{}
		if got, err := p.s.survey(t.Context(), []byte(`{}`)); err != nil || got != changed {
			t.Fatal("survey", got, err)
		}
		return stored(t, p.s, p.run.ID).Standing
	}
	// The work is committed, and no branch has it.
	if now := survey(true); now == nil || !now.Committed || now.Files == 0 || len(now.Into) > 0 {
		t.Fatal("committed work", now)
	}
	survey(false)
	p.Git(p.root, "merge", "--no-ff", "-m", "by hand", branch)
	if now := survey(true); now.Committed || now.Files != 0 || !now.Unpushed || len(now.Into) != 1 || now.Into[0] != "main" {
		t.Fatal("merged work", now)
	}
	if got := stored(t, p.s, p.run.ID).Status; got != "Merged" {
		t.Fatal("status", got)
	}
	if err := os.WriteFile(filepath.Join(worktree, "later.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if now := survey(true); now.Committed || now.Added != 2 {
		t.Fatal("new files", now)
	}
	// A run that has just finished is looked at alone and at once.
	if err := os.WriteFile(filepath.Join(worktree, "last.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := p.s.survey(t.Context(), []byte(`{"id":"other"}`)); err != nil || got != false {
		t.Fatal("another run", got, err)
	}
	if got, err := p.s.survey(t.Context(), encodeRun(t, map[string]any{"id": p.run.ID})); err != nil || got != true || stored(t, p.s, p.run.ID).Standing.Added != 3 {
		t.Fatal("one run", got, err)
	}
	// A second look at all of them right after the first one reads nothing.
	if got, err := p.s.survey(t.Context(), []byte(`{}`)); err != nil || got != false {
		t.Fatal("a look too soon", got, err)
	}
}

// The agent said which actions fit the work that it had done. That is still true after a question,
// and says nothing about work that has changed since.
func TestActionsFitTheWorkThatTheAgentSaw(t *testing.T) {
	p := publishedRun(t)
	worktree := p.run.directories()[0]
	named := []string{"merge", "pull_request"}
	fit := func(why string, want []string) {
		t.Helper()
		if _, err := p.s.survey(t.Context(), encodeRun(t, map[string]any{"id": p.run.ID})); err != nil {
			t.Fatal(err)
		}
		st, _, err := p.s.read()
		if err != nil {
			t.Fatal(err)
		}
		if got := st.view(st.find(p.run.ID), nil).Fits; !slices.Equal(got, want) || (got == nil) != (want == nil) {
			t.Fatalf("%s: %q", why, got)
		}
	}
	say := func(role, text string) {
		change(t, p.s, func(st *state) {
			r := st.find(p.run.ID)
			r.Messages = append(r.Messages, message{Role: role, Text: text})
		})
	}
	offer := func(actions []string) {
		change(t, p.s, func(st *state) {
			r := st.find(p.run.ID)
			r.Offered = offered{Round: r.rounds(), Actions: actions}
		})
	}
	fit("an agent that said nothing", nil)
	say("You", "Test it on Dev too")
	offer(named)
	fit("the turn that named them", named)
	say("You", "Why two retries?")
	fit("an answer", named)
	change(t, p.s, func(st *state) { st.find(p.run.ID).Status = "Running" })
	fit("the agent at work", nil)
	change(t, p.s, func(st *state) { st.find(p.run.ID).Status = "In review" })
	if err := os.WriteFile(filepath.Join(worktree, "later.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fit("new work", nil)
	// Work that is not finished has no action. That is more than an agent that says nothing.
	offer([]string{})
	fit("unfinished work", []string{})
	say("You", "Go on")
	fit("a question about it", []string{})
}

// A ticket that was closed after the last change is closed with this work. So an answer, a
// build in the folder or a look at it may not pass for a change of the agent.
func TestWorkKnowsWhenItsAgentLastChangedIt(t *testing.T) {
	p := publishedRun(t)
	worktree := p.run.directories()[0]
	edit := func(change func(*run)) {
		t.Helper()
		st, n, err := p.s.read()
		if err != nil {
			t.Fatal(err)
		}
		change(st.find(p.run.ID))
		if err := p.s.DB.Put("state", n, st); err != nil {
			t.Fatal(err)
		}
	}
	// A turn moves only the time of the run. Whether it changed the work is for Git to say.
	turn := func(at time.Time, text string) {
		t.Helper()
		if text != "" {
			if err := os.WriteFile(filepath.Join(worktree, "work"), []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		edit(func(r *run) { r.Updated = at })
	}
	since := func() time.Time {
		t.Helper()
		p.s.surveyed = time.Time{}
		if _, err := p.s.survey(t.Context(), []byte(`{}`)); err != nil {
			t.Fatal(err)
		}
		return stored(t, p.s, p.run.ID).Standing.Since
	}
	first := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	edit(func(r *run) { r.Updated, r.Standing, r.Work = first, nil, "" })
	if got := since(); !got.Equal(first) {
		t.Fatal("the first turn", got)
	}
	turn(first.Add(time.Hour), "")
	if got := since(); !got.Equal(first) {
		t.Fatal("an answer", got)
	}
	// The change is as large as before, and still another one.
	turn(first.Add(2*time.Hour), "Word")
	changed := since()
	turn(first.Add(3*time.Hour), "Work")
	if got := since(); !changed.Equal(first.Add(2*time.Hour)) || !got.Equal(first.Add(3*time.Hour)) {
		t.Fatal("changes", changed, got)
	}
	// A run from an earlier version keeps no time until its agent works again.
	edit(func(r *run) { r.Standing.Since, r.Work = time.Time{}, "" })
	if got := since(); !got.IsZero() {
		t.Fatal("an older run", got)
	}
	turn(first.Add(4*time.Hour), "More")
	if got := since(); !got.Equal(first.Add(4 * time.Hour)) {
		t.Fatal("an older run that goes on", got)
	}
	p.commit("Final")
	before := time.Now().Add(-time.Second)
	p.Git(p.root, "merge", "--no-ff", "-m", "by hand", p.run.Checkouts[0].Branch)
	if got := since(); got.Before(before) {
		t.Fatal("a merge", got)
	}
}
