package git

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

func TestTheCheckoutOfARelease(t *testing.T) {
	gittest.Full(t)
	root, first, git := sample(t)
	place := filepath.Join(filepath.Dir(root), "release")
	write(t, filepath.Join(root, "two"), "two")
	git("add", "two")
	git("commit", "-q", "-m", "two")
	second := Head(t.Context(), root)
	if err := Checkout(t.Context(), root, "main", place); err == nil {
		t.Fatal("took a name for a commit")
	}
	// The developer goes on in their folder, and the release has its own commit.
	write(t, filepath.Join(root, "two"), "changed")
	if err := Checkout(t.Context(), root, first, place); err != nil {
		t.Fatal(err)
	}
	r, err := Inspect(t.Context(), place)
	if err != nil || r.Head != first || r.Branch != "" || r.Dirty {
		t.Fatalf("%+v %v", r, err)
	}
	if err := Checkout(t.Context(), root, second, place); err == nil {
		t.Fatal("took a folder that exists")
	}
	write(t, filepath.Join(place, "build.log"), "left behind")
	if err := Discard(t.Context(), root, place); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(place); !os.IsNotExist(err) {
		t.Fatal("it is still there")
	}
	if err := Checkout(t.Context(), root, second, place); err != nil {
		t.Fatal("the place is not free again", err)
	}
}

func TestABranchMovesOnToALaterCommit(t *testing.T) {
	gittest.Full(t)
	root, first, git := sample(t)
	place := filepath.Join(filepath.Dir(root), "worktree")
	if _, err := Prepare(t.Context(), root, "main", first, "update/check", place); err != nil {
		t.Fatal(err)
	}
	git("commit", "-q", "--allow-empty", "-m", "two")
	second := Head(t.Context(), root)
	for range 2 {
		if err := Forward(t.Context(), place, second); err != nil || Head(t.Context(), place) != second {
			t.Fatal(err)
		}
	}
	if err := Forward(t.Context(), place, "main"); err == nil {
		t.Fatal("took a name")
	}
	// Work of its own is not thrown away.
	git("-C", place, "commit", "-q", "--allow-empty", "-m", "own")
	own := Head(t.Context(), place)
	git("commit", "-q", "--allow-empty", "-m", "three")
	if err := Forward(t.Context(), place, Head(t.Context(), root)); err == nil || Head(t.Context(), place) != own {
		t.Fatal("lost work", err)
	}
}
