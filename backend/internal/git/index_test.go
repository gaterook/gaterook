package git

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

func TestCommittedPathsSelectsPinnedRegularFilesOnly(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	for _, name := range []string{"first.go", "second.md", "unsafe\nname"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("first.go", filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "names")
	if err := os.Remove(filepath.Join(root, "first.go")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "private.tmp"), []byte("local"), 0600); err != nil {
		t.Fatal(err)
	}
	run("add", "private.tmp")
	repo, err := Inspect(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := IndexHead(t.Context(), root, "other"); err == nil {
		t.Fatal("unbound repository")
	}
	pin, err := IndexHead(t.Context(), root, repo.Identity())
	if err != nil {
		t.Fatal(err)
	}
	names, err := CommittedPaths(t.Context(), root, repo.Identity(), pin)
	if err != nil || !slices.Equal(names, []string{"first.go", "second.md"}) {
		t.Fatal(names, err)
	}
	run("commit", "-m", "advance")
	if _, err := CommittedPaths(t.Context(), root, repo.Identity(), pin); err == nil {
		t.Fatal("stale tree")
	}
}
