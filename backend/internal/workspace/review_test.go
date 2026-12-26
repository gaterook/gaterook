package workspace

import (
	"context"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// changedFolders prepares a run with a worktree in each of two repositories.
func changedFolders(t *testing.T, s *Service) *run {
	t.Helper()
	names := []string{"one", "two"}
	start := command{Project: "project", ProjectRevision: 1}
	r := &run{summary: summary{ID: "safe123", Project: "project", Revision: 1, Status: "In review"}}
	change(t, s, func(st *state) {
		for _, id := range names {
			root, head := setupRepository(t)
			repo, err := git.Inspect(t.Context(), root)
			if err != nil {
				t.Fatal(err)
			}
			st.Roots[id] = folder{Path: root, Name: id, Identity: repo.Identity()}
			start.Checkouts = append(start.Checkouts, selection{ID: id, Base: "main", Head: head})
		}
		st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: names}}
		if err := s.prepare(t.Context(), st, r, start); err != nil {
			t.Fatal(err)
		}
		st.Runs = append(st.Runs, *r)
	})
	return r
}

func TestOneAnswerHasEveryRepositoryThatFits(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r := changedFolders(t, s)
	read := func(folder string) (git.Diff, map[string]git.Diff) {
		t.Helper()
		v, err := s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": r.ID, "folder": folder}))
		if err != nil {
			t.Fatal(err)
		}
		all := v.(map[string]any)
		return all["diff"].(git.Diff), all["others"].(map[string]git.Diff)
	}
	write := func(folder int, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(r.directories()[folder], "work"), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(0, "first")
	if _, others := read("one"); len(others) != 0 {
		t.Fatal("an unchanged repository is in the answer", others)
	}
	write(1, "second")
	one, others := read("one")
	two, back := read("two")
	if len(others) != 1 || others["two"] != two || back["one"] != one || !strings.Contains(two.Patch, "second") {
		t.Fatal("a repository looks different on its own", others, back)
	}
	// Each digest stands for its own repository.
	commit := func(folder, digest string) error {
		_, err := s.review(t.Context(), "review.commit", encodeRun(t, map[string]any{"id": r.ID, "folder": folder, "digest": digest, "title": "Work"}))
		return err
	}
	if err := commit("one", others["two"].Digest); !errors.Is(err, stale) {
		t.Fatal("committed another repository", err)
	}
	if err := commit("two", others["two"].Digest); err != nil {
		t.Fatal(err)
	}
	// A third of the text that a patch may have, but markup takes more room in an answer.
	write(0, strings.Repeat("<a>\n", 20000))
	if _, others := read("two"); len(others) != 0 {
		t.Fatal("an answer above its limit")
	}
	if one, others := read("one"); len(others) != 0 || one.Truncated {
		t.Fatal("the asked repository does not come first", len(others), one.Truncated)
	}
}

// A merge ends the work so far. The same conversation goes on from there.
func TestAMergedRunGoesOn(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, head := changedRun(t, s)
	mergeApp(t, s, r.ID, "cursor")
	folder := r.directories()[0]
	shown := func() (reviewed, string) {
		t.Helper()
		v, err := s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)["checkouts"].([]reviewed)[0], v.(map[string]any)["diff"].(git.Diff).Patch
	}
	act := func(method, target string) error {
		t.Helper()
		v, err := s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil {
			t.Fatal(err)
		}
		digest := v.(map[string]any)["diff"].(git.Diff).Digest
		_, err = s.review(t.Context(), method, encodeRun(t, map[string]any{"id": r.ID, "folder": "one", "digest": digest, "target": target, "title": "Work"}))
		return err
	}
	// A turn of the agent, up to the status that it ends with.
	turn := func(work func()) string {
		t.Helper()
		change(t, s, func(st *state) {
			if err := s.resume(t.Context(), st, st.find(r.ID)); err != nil {
				t.Fatal(err)
			}
		})
		work()
		status := s.outcome(t.Context(), r.ID)
		change(t, s, func(st *state) { st.find(r.ID).Status = status })
		return status
	}
	write := func(name string) func() {
		return func() {
			t.Helper()
			if err := os.WriteFile(filepath.Join(folder, name), []byte(name+" of the run"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	merge := func(target string) {
		t.Helper()
		for _, method := range []string{"review.commit", "review.execute"} {
			if err := act(method, target); err != nil {
				t.Fatal(method, target, err)
			}
		}
		if status := stored(t, s, r.ID).Status; status != "Merged" {
			t.Fatal(status)
		}
	}
	parts := func(want ...string) {
		t.Helper()
		_, patch := shown()
		for _, name := range []string{"work", "more", "last"} {
			if strings.Contains(patch, "b/"+name) != slices.Contains(want, name) {
				t.Fatalf("want %v:\n%s", want, patch)
			}
		}
	}

	// The base branch still waits for all of it.
	merge("develop")
	if status := turn(write("more")); status != "In review" {
		t.Fatal(status)
	}
	if row, _ := shown(); row.Merged || row.Into != "" {
		t.Fatal(row)
	}
	parts("work", "more")
	merge("main")
	parts("work", "more")

	// A question changes nothing, so there is nothing to review either.
	if status := turn(func() {}); status != "Merged" {
		t.Fatal(status)
	}
	if row, _ := shown(); !row.Merged || row.Into != "main" {
		t.Fatal(row)
	}
	parts("work", "more")

	// The base branch has the work so far. The other one does not.
	if status := turn(write("last")); status != "In review" {
		t.Fatal(status)
	}
	parts("last")
	if err := act("review.commit", ""); err != nil {
		t.Fatal(err)
	}
	if err := act("review.execute", "develop"); err == nil || err.Error() != "TARGET_BEHIND" {
		t.Fatal("merged more than the review shows", err)
	}
	if err := act("review.execute", "main"); err != nil {
		t.Fatal(err)
	}
	parts("last")
	for _, name := range []string{"work", "more", "last"} {
		if _, err := os.Stat(filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}

	// The agent can rewrite the merged commit. Its new form is the work to review.
	turn(func() {
		for _, args := range [][]string{{"reset", "-q", "--soft", head}, {"-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "-m", "one commit"}} {
			cmd := exec.CommandContext(t.Context(), "/usr/bin/git", args...)
			cmd.Dir = folder
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatal(err, string(out))
			}
		}
	})
	if row, _ := shown(); row.Merged {
		t.Fatal(row)
	}
	parts("work", "more", "last")
}

// A merge into a local branch is not the end: the work can still be tested,
// published and changed by hand.
func TestMergedWorkStaysInReach(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, _, _ := changedRun(t, s)
	mergeApp(t, s, r.ID, "copilot")
	act := func(method string, input map[string]any) (any, error) {
		t.Helper()
		v, err := s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil || method == "review.diff" {
			return v, err
		}
		request := map[string]any{"id": r.ID, "folder": "one", "digest": v.(map[string]any)["diff"].(git.Diff).Digest}
		maps.Copy(request, input)
		return s.Handle(t.Context(), method, encodeRun(t, request))
	}
	must := func(method string, input map[string]any) any {
		t.Helper()
		v, err := act(method, input)
		if err != nil {
			t.Fatal(method, err)
		}
		return v
	}
	commit := map[string]any{"title": "Work"}
	// The agent has tested what GateRook then commits and merges.
	passTest(t, s, r.ID)
	must("review.commit", commit)
	for _, target := range []string{"develop", "main"} {
		must("review.execute", map[string]any{"target": target})
		if v := must("review.diff", nil).(map[string]any)["tested"].([]string); !slices.Equal(v, []string{onDev}) {
			t.Fatal("a commit or a merge takes the test back", v)
		}
		// There is no GitHub CLI: a preview that passes every local check ends there.
		if _, err := act("pull.preview", commit); err != programs.Missing("gh") {
			t.Fatal(err)
		}
		if _, err := act("pull.preview", map[string]any{"digest": "another"}); !errors.Is(err, stale) {
			t.Fatal("a preview of something else", err)
		}
	}
	if err := os.WriteFile(filepath.Join(r.directories()[0], "more"), []byte("by hand"), 0600); err != nil {
		t.Fatal(err)
	}
	must("review.commit", commit)
	if status := stored(t, s, r.ID).Status; status != "In review" {
		t.Fatal("new work after a merge", status)
	}
	if v := must("review.diff", nil).(map[string]any)["tested"].([]string); len(v) != 0 {
		t.Fatal("a commit brings the test back", v)
	}
	must("review.execute", map[string]any{"target": "main"})
	if status := stored(t, s, r.ID).Status; status != "Merged" {
		t.Fatal(status)
	}
}

// Earlier versions kept no commit of a merge, because a run ended with it.
func TestAnOldMergedRunShowsAllOfItsWorkAgain(t *testing.T) {
	s := runWorkspace(t)
	r, _, _ := changedRun(t, s)
	change(t, s, func(st *state) {
		r := st.find(r.ID)
		r.Status, r.Checkouts[0].Merged = "Merged", true
	})
	set := func() reviewSet {
		t.Helper()
		st, _, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		set, err := inspectSet(t.Context(), st, st.find(r.ID), "")
		if err != nil {
			t.Fatal(err)
		}
		return set
	}
	if !set().rows[0].Merged {
		t.Fatal("a merge is lost")
	}
	change(t, s, func(st *state) {
		if err := s.resume(t.Context(), st, st.find(r.ID)); err != nil {
			t.Fatal(err)
		}
		st.find(r.ID).reopen()
	})
	if v := set(); v.rows[0].Merged || !v.rows[0].Changed || s.outcome(t.Context(), r.ID) != "In review" {
		t.Fatal("work without a review", v.rows)
	}
}

func TestNothingWaitsForTheChangesOfARun(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, _, _ := changedRun(t, s)
	during := func(act func()) error {
		t.Helper()
		_, err := s.readReview(t.Context(), r.ID, "", func(ctx context.Context, st *state, r *run, folder string) (reviewSet, error) {
			if !s.mu.TryLock() {
				t.Fatal("the workspace waits for the changes of one run")
			}
			s.mu.Unlock()
			act()
			return inspectSet(ctx, st, r, folder)
		})
		return err
	}
	if err := during(func() {}); err != nil {
		t.Fatal(err)
	}
	// Changes of a turn that began in the meantime are not the result of the last one.
	if err := during(func() { s.turns[r.ID] = &turn{} }); !errors.Is(err, busy) {
		t.Fatal("changes of a working agent", err)
	}
	delete(s.turns, r.ID)
	if err := during(func() { change(t, s, func(st *state) { st.find(r.ID).Revision++ }) }); !errors.Is(err, busy) {
		t.Fatal("changes of an earlier revision", err)
	}
	// Only the reports of a test may come in between. Its end is news.
	reports := func(st *state) { st.find(r.ID).Revision++ }
	change(t, s, func(st *state) {
		st.find(r.ID).Tests = map[string]*test{onDev: {tested: tested{Environment: onDev, State: running, Checks: []check{{Title: "It works"}}}, ID: "test"}}
	})
	s.turns[r.ID] = &turn{}
	if err := during(func() { change(t, s, reports) }); err != nil {
		t.Fatal("changes during a test", err)
	}
	if err := during(func() { change(t, s, func(st *state) { reports(st); st.find(r.ID).Since++ }) }); !errors.Is(err, busy) {
		t.Fatal("changes from before a test", err)
	}
	if err := during(func() {
		change(t, s, func(st *state) { reports(st); st.find(r.ID).closeTest(time.Now(), true, false) })
		delete(s.turns, r.ID)
	}); !errors.Is(err, busy) {
		t.Fatal("changes from before the end of a test", err)
	}
	if err := during(func() { change(t, s, func(st *state) { st.Runs = nil }) }); !errors.Is(err, denied) {
		t.Fatal("changes of a run that is gone", err)
	}
}
