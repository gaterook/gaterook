package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git"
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
	s := runWorkspace(t)
	r, root, head := changedRun(t, s)
	shown := func() git.Diff {
		t.Helper()
		v, err := s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)["diff"].(git.Diff)
	}
	act := func(method, target string) {
		t.Helper()
		if _, err := s.review(t.Context(), method, encodeRun(t, map[string]any{"id": r.ID, "folder": "one", "digest": shown().Digest, "target": target, "title": "Work"})); err != nil {
			t.Fatal(method, target, err)
		}
	}
	next := func() (checkout, grant) {
		t.Helper()
		change(t, s, func(st *state) {
			r := st.find(r.ID)
			if r.Status != "Merged" {
				t.Fatal(r.Status)
			}
			if err := s.resume(t.Context(), st, r); err != nil {
				t.Fatal(err)
			}
			r.Status = "In review"
		})
		r := stored(t, s, r.ID)
		return r.Checkouts[0], r.Grants[0]
	}
	act("review.commit", "")
	act("review.execute", "develop")
	// The base branch still waits for all of it.
	if c, g := next(); c.Merged || c.Into != "" || g.BaseSHA != head || !strings.Contains(shown().Patch, "done") {
		t.Fatal(c, g)
	}
	act("review.execute", "main")
	if c, g := next(); c.Merged || c.Into != "" || g.BaseSHA == head || g.Merged != "" || shown().Patch != "" {
		t.Fatal(c, g)
	}
	if err := os.WriteFile(filepath.Join(r.directories()[0], "more"), []byte("later"), 0600); err != nil {
		t.Fatal(err)
	}
	if patch := shown().Patch; !strings.Contains(patch, "later") || strings.Contains(patch, "done") {
		t.Fatal(patch)
	}
	act("review.commit", "")
	act("review.execute", "main")
	for _, name := range []string{"work", "more"} {
		if _, err := os.Stat(filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNothingWaitsForTheChangesOfARun(t *testing.T) {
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
	if err := during(func() { change(t, s, func(st *state) { st.Runs = nil }) }); !errors.Is(err, denied) {
		t.Fatal("changes of a run that is gone", err)
	}
}
