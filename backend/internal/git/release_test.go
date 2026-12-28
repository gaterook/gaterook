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
	if err := Remove(t.Context(), root, "", first, place); err != nil {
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
	root, _, git := sample(t)
	write(t, filepath.Join(root, ".gitignore"), "packages/\n")
	git("add", ".gitignore")
	git("commit", "-q", "-m", "ignore")
	first := Head(t.Context(), root)
	place := filepath.Join(filepath.Dir(root), "worktree")
	if _, err := Prepare(t.Context(), root, "main", first, "update/check", place); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, "two"), "two")
	git("add", "two")
	git("commit", "-q", "-m", "two")
	second := Head(t.Context(), root)
	// What an agent has left there would be checked in place of the commit. Its packages save time.
	leave := func() {
		if err := os.MkdirAll(filepath.Join(place, "packages"), 0700); err != nil {
			t.Fatal(err)
		}
		write(t, filepath.Join(place, "packages", "one"), "installed")
		write(t, filepath.Join(place, ".gitignore"), "packages/\n*.log\n")
		write(t, filepath.Join(place, "own.txt"), "left behind")
		git("-C", place, "add", "own.txt")
	}
	for range 2 {
		leave()
		if err := Forward(t.Context(), place, second); err != nil {
			t.Fatal(err)
		}
		r, err := Inspect(t.Context(), place)
		if err != nil || r.Head != second || r.Branch != "update/check" || r.Dirty {
			t.Fatalf("%+v %v", r, err)
		}
		if _, err := os.Lstat(filepath.Join(place, "packages", "one")); err != nil {
			t.Fatal("the packages have to be installed again")
		}
		if _, err := os.Lstat(filepath.Join(place, "own.txt")); !os.IsNotExist(err) {
			t.Fatal("not the files of the commit")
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
