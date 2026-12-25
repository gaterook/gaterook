package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

func gone(t *testing.T, path string) bool {
	t.Helper()
	_, err := os.Lstat(path)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return err != nil
}

func TestDeletedRunLosesNoWorkUnseen(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	dir := r.directories()[0]
	change(t, s, func(st *state) {
		st.Runs = append(st.Runs, run{summary: summary{ID: "other", Status: "Stopped", Revision: 4}})
		st.Drafts = map[string]draft{r.ID: {Text: "unsent"}, "other": {Text: "stays"}, "launch": {Text: "stays"}}
	})
	call := func(method string, input map[string]any) (any, error) {
		t.Helper()
		return s.Handle(t.Context(), method, encodeRun(t, input))
	}
	lost, err := call("run.delete.preview", map[string]any{"id": r.ID})
	if err != nil || !reflect.DeepEqual(lost, []loss{{Name: "One", Files: 1}}) {
		t.Fatal(lost, err)
	}
	for title, c := range map[string]struct {
		input map[string]any
		want  error
	}{
		"a file that nobody has committed": {map[string]any{"id": r.ID, "revision": 1}, stale},
		"another revision":                 {map[string]any{"id": r.ID, "revision": 9, "unsaved": true}, stale},
		"another run":                      {map[string]any{"id": "none", "revision": 1, "unsaved": true}, denied},
		"a word too many":                  {map[string]any{"id": r.ID, "revision": 1, "unsaved": true, "force": true}, invalid},
	} {
		if _, err := call("run.delete", c.input); !errors.Is(err, c.want) {
			t.Error(title, err)
		}
	}
	whole := map[string]any{"id": r.ID, "revision": 1, "unsaved": true}
	s.turns[r.ID] = &turn{}
	if _, err := call("run.delete", whole); !errors.Is(err, busy) {
		t.Error("deleted under its agent", err)
	}
	delete(s.turns, r.ID)
	s.hold(r.ID)
	if _, err := call("run.delete", whole); !errors.Is(err, busy) {
		t.Error("deleted during a push", err)
	}
	s.release(r.ID)
	if s.Wait(); stored(t, s, r.ID) == nil || gone(t, dir) {
		t.Fatal("a refusal deleted something")
	}

	if _, err := call("run.delete", whole); err != nil {
		t.Fatal(err)
	}
	s.Wait()
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Runs) != 1 || st.Runs[0].ID != "other" || len(st.Drafts) != 2 || st.Drafts[r.ID].Text != "" || len(st.Discarded) != 0 || len(s.publishing) != 0 {
		t.Error(st.Runs, st.Drafts, st.Discarded, s.publishing)
	}
	if !gone(t, dir) || strings.Count(gitIn(t, root, "worktree", "list", "--porcelain"), "worktree ") != 1 {
		t.Error("the worktree is still there")
	}
	// Nobody has committed to its branch, so nothing is on it.
	if branches := gitIn(t, root, "branch", "--format=%(refname:short)"); branches != "develop\nmain" {
		t.Error(branches)
	}
	if _, err := call("run.delete", whole); !errors.Is(err, denied) {
		t.Error("deleted twice", err)
	}
}

func TestDeletedRunLeavesCommitsAndOriginalFolders(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	own, original := r.directories()[0], t.TempDir()
	gitIn(t, own, "add", ".")
	gitIn(t, own, "commit", "-m", "work")
	commit := gitIn(t, own, "rev-parse", "HEAD")
	// The repository has left the run since, and only folders of the developer are in it.
	foreign := filepath.Join(s.Root, "checkouts", "another-0")
	for _, dir := range []string{foreign, original} {
		if err := os.MkdirAll(filepath.Join(dir, "kept"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	change(t, s, func(st *state) {
		r := st.find(r.ID)
		r.Removed = []removed{{r.Checkouts[0], r.Grants[0]}}
		r.Checkouts = []checkout{{ID: "two", Name: "Two", Base: "main", Branch: "main", Direct: true}, {ID: "three", Name: "Three", Direct: true}, {ID: "four", Name: "Four", Base: "main", Branch: "update/four"}}
		r.Grants = []grant{{Folder: "two", Directory: original, Root: original}, {Folder: "three", Directory: original, Root: original}, {Folder: "four", Directory: foreign, Root: root}}
	})
	if lost, err := s.Handle(t.Context(), "run.delete.preview", encodeRun(t, map[string]any{"id": r.ID})); err != nil || len(lost.([]loss)) != 0 {
		t.Fatal(lost, err)
	}
	if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": r.ID, "revision": 1})); err != nil {
		t.Fatal(err)
	}
	if s.Wait(); stored(t, s, r.ID) != nil || !gone(t, own) {
		t.Error("the run or its worktree is still there")
	}
	if gitIn(t, root, "rev-parse", r.Checkouts[0].Branch) != commit {
		t.Error("lost a commit")
	}
	if gone(t, filepath.Join(original, "kept")) || gone(t, filepath.Join(foreign, "kept")) {
		t.Error("deleted a folder that was not made for the run")
	}
}

// A folder that cannot be read can hold anything, and one that is missing holds nothing.
func TestWorkThatCannotBeReadIsNamed(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, _, _ := changedRun(t, s)
	dir := r.directories()[0]
	if err := os.Remove(filepath.Join(dir, ".git")); err != nil {
		t.Fatal(err)
	}
	preview := func() any {
		t.Helper()
		lost, err := s.Handle(t.Context(), "run.delete.preview", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil {
			t.Fatal(err)
		}
		return lost
	}
	if lost := preview(); !reflect.DeepEqual(lost, []loss{{Name: "One", More: true}}) {
		t.Error(lost)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if lost := preview(); !reflect.DeepEqual(lost, []loss{}) {
		t.Error(lost)
	}
	if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": r.ID, "revision": 1})); err != nil {
		t.Error("a run without its folder stays forever", err)
	}
}

func TestWorktreesOfDeletedRunsGoAtTheNextStart(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	change(t, s, func(st *state) {
		st.Runs, st.Discarded = nil, s.worktrees(st.find(r.ID))
	})
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	s.Wait()
	st, _, err := s.read()
	if err != nil || len(st.Discarded) != 0 || !gone(t, r.directories()[0]) {
		t.Error(st.Discarded, err)
	}
	if list := gitIn(t, root, "worktree", "list", "--porcelain"); strings.Count(list, "worktree ") != 1 {
		t.Error(list)
	}
}
