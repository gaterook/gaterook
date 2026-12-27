package workspace

import (
	"os"
	"path/filepath"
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
