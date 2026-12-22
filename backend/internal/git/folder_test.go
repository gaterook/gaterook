package git

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

func plain(t *testing.T, names ...string) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(append([]string{root}, names...)...)
	if err := os.MkdirAll(path, 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAnyFolderOpens(t *testing.T) {
	gittest.Full(t)
	ctx := t.Context()
	root, head, run := sample(t)
	f, err := Open(ctx, root)
	if err != nil || f.Repository == nil || f.Repository.Head != head || f.Reason != "" || f.Identity != f.Repository.Identity() || f.Identity == f.Place || !f.Is(f.Identity) || !f.Is(f.Place) || f.Is("") {
		t.Fatal(f, err)
	}
	link := filepath.Join(filepath.Dir(root), "link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if again, err := Open(ctx, link); err != nil || again.Root != root || again.Identity != f.Identity {
		t.Fatal("a link leads to another folder", again, err)
	}
	child := filepath.Join(root, "packages", "app")
	if err := os.MkdirAll(child, 0700); err != nil {
		t.Fatal(err)
	}
	unsafe, _, set := sample(t)
	set("config", "filter.hostile.clean", "bad")
	fresh := plain(t, "fresh")
	if _, err := command(ctx, fresh, "init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	broken := plain(t, "broken")
	if err := os.WriteFile(filepath.Join(broken, ".git"), []byte("gitdir: /nowhere\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for path, reason := range map[string]string{plain(t, "notes"): None, child: Inside, unsafe: Settings, fresh: Empty, broken: Other} {
		f, err := Open(ctx, path)
		if err != nil || f.Root != path || f.Repository != nil || f.Reason != reason || f.Identity == "" {
			t.Fatal(path, f, err)
		}
		// The repository stays the same one while Git cannot be used in it.
		if known := reason == Settings || reason == Empty; known == (f.Identity == f.Place) {
			t.Fatal(reason, "identity", f)
		}
	}
	run("switch", "--detach")
	if d, err := Open(ctx, root); err != nil || d.Repository == nil || d.Repository.Branch != "" || d.Repository.Head != head || d.Repository.Heads["main"] != head || d.Identity != f.Identity {
		t.Fatal("a detached checkout", d, err)
	}
}

func TestAFolderStaysTheSameWhenItBecomesARepository(t *testing.T) {
	gittest.Full(t)
	ctx, path := t.Context(), plain(t, "notes")
	before, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-b", "main"}, {"-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-m", "first"}} {
		if _, err := command(ctx, path, args...); err != nil {
			t.Fatal(err)
		}
	}
	after, err := Open(ctx, path)
	if err != nil || after.Repository == nil || after.Identity == before.Identity || !after.Is(before.Identity) {
		t.Fatal(after, err)
	}
	// Another folder at the same place is another folder, with or without Git.
	if os.Rename(path, path+"-old") != nil || os.Mkdir(path, 0700) != nil {
		t.Fatal("move")
	}
	if other, err := Open(ctx, path); err != nil || other.Is(before.Identity) || other.Is(after.Identity) {
		t.Fatal(other, err)
	}
}

func TestFoldersThatAgentsNeverGet(t *testing.T) {
	ctx := t.Context()
	root, _, run := sample(t)
	bare := filepath.Join(filepath.Dir(root), "bare")
	run("init", "--bare", bare)
	for _, path := range []string{filepath.Join(root, ".git"), filepath.Join(root, ".git", "hooks"), bare, plain(t, ".ssh"), plain(t, ".aws", "sso")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
		if f, err := Open(ctx, path); !errors.Is(err, Guarded) {
			t.Fatal(path, f, err)
		}
	}
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"", "/", ".", "relative", file, filepath.Join(root, "missing"), root + "\n"} {
		if f, err := Open(ctx, path); err == nil {
			t.Fatal(path, f)
		}
	}
	stopped, stop := context.WithCancel(ctx)
	stop()
	if f, err := Open(stopped, root); !errors.Is(err, context.Canceled) {
		t.Fatal("a stopped look says something about the folder", f, err)
	}
}

func TestAMissingGitIsNamedOnlyWhereItIsNeeded(t *testing.T) {
	gittest.Full(t)
	root, _, _ := sample(t)
	notes := plain(t, "notes")
	before := programs.Places
	programs.Places = func() []string { return nil }
	defer func() { programs.Places = before }()
	if f, err := Open(t.Context(), notes); err != nil || f.Reason != None {
		t.Fatal(f, err)
	}
	if f, err := Open(t.Context(), root); err == nil || err.Error() != "GIT_REQUIRED" || f.Place == "" {
		t.Fatal(f, err)
	}
	if _, err := Inspect(t.Context(), root); err == nil || err.Error() != "GIT_REQUIRED" {
		t.Fatal(err)
	}
}
