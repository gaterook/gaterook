package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sample(t *testing.T) (string, string, func(...string) string) {
	t.Helper()
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(parent, "main")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) string {
		t.Helper()
		out, err := command(t.Context(), root, args...)
		if err != nil {
			t.Fatal(args, err)
		}
		return strings.TrimSpace(out)
	}
	run("init", "-b", "main")
	run("config", "user.email", "test@example.org")
	run("config", "user.name", "Test")
	run("commit", "--allow-empty", "-m", "base")
	return root, run("rev-parse", "HEAD"), run
}
func TestIsolationAndReview(t *testing.T) {
	root, head, _ := sample(t)
	ctx := t.Context()
	dest := filepath.Join(filepath.Dir(root), "run")
	repo, err := Prepare(ctx, root, "main", head, "update/test", dest)
	if err != nil {
		t.Fatal(err)
	}
	if repo.Branch != "update/test" || repo.Dirty {
		t.Fatalf("unexpected checkout: %+v", repo)
	}
	initial, err := Review(ctx, dest, head)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dest, "file"), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	now, err := Review(ctx, dest, head)
	if err != nil || !strings.Contains(now.Patch, "hello") || now.Digest == initial.Digest {
		t.Fatal(now, err)
	}
	if _, err := Merge(ctx, root, dest, head, head, now.Digest); err == nil {
		t.Fatal("dirty merge")
	}
	if _, err := command(ctx, dest, "add", "file"); err != nil {
		t.Fatal(err)
	}
	if _, err := command(ctx, dest, "commit", "-m", "file"); err != nil {
		t.Fatal(err)
	}
	if _, err := Merge(ctx, root, dest, head, head, now.Digest); err == nil {
		t.Fatal("stale merge")
	}
	committed, err := Review(ctx, dest, head)
	if err != nil {
		t.Fatal(err)
	}
	merged, err := Merge(ctx, root, dest, head, head, committed.Digest)
	if err != nil || merged == head {
		t.Fatal(merged, err)
	}
}
func TestNoImplicitRepositoryOrExecutable(t *testing.T) {
	root, head, run := sample(t)
	ctx := t.Context()
	child := filepath.Join(root, "child")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := Inspect(ctx, child); err == nil {
		t.Fatal("parent discovery")
	}
	if _, err := Prepare(ctx, root, "main", strings.Repeat("a", 40), "update/test", child); err == nil {
		t.Fatal("stale branch")
	}
	if _, err := Review(ctx, root, "--help"); err == nil {
		t.Fatal("revision option")
	}
	if err := os.Symlink(root, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if _, err := Review(ctx, root, head); err == nil {
		t.Fatal("followed link")
	}
	run("config", "filter.hostile.clean", "bad")
	if _, err := Inspect(ctx, root); err == nil {
		t.Fatal("unsafe config accepted")
	}
	c, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := Inspect(c, root); err == nil {
		t.Fatal("cancelled command")
	}
}

func TestReviewedCommit(t *testing.T) {
	root, head, _ := sample(t)
	ctx := t.Context()
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(ctx, root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dest, "readme.md")
	if err := os.WriteFile(file, []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	d, err := Review(ctx, dest, head)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("edited"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Commit(ctx, dest, head, d.Digest, "Edit"); err == nil {
		t.Fatal("stale commit")
	}
	d, err = Review(ctx, dest, head)
	if err != nil {
		t.Fatal(err)
	}
	sha, err := Commit(ctx, dest, head, d.Digest, "Edit")
	if err != nil {
		t.Fatal(err)
	}
	r, err := Inspect(ctx, dest)
	if err != nil || r.Dirty || r.Head != sha || r.Heads["main"] != head {
		t.Fatalf("commit mismatch %+v: %v", r, err)
	}
}

// The preview must read like the patch Git writes once the same files are staged.
func TestUntrackedFilesReadLikeAPatch(t *testing.T) {
	root, head, run := sample(t)
	ctx := t.Context()
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(ctx, root, "main", head, "update/new", dest); err != nil {
		t.Fatal(err)
	}
	forged := "diff --git a/other b/other\n--- a/other\n+++ b/other\n@@ -1 +1 @@\n-safe\n+unsafe"
	for name, text := range map[string]string{"empty": "", "notes.md": "one\ntwo\n", "forged.txt": forged, "caf\u00e9 \"menu\".txt": "crème\r\n"} {
		if err := os.WriteFile(filepath.Join(dest, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	d, err := Review(ctx, dest, head)
	if err != nil || d.Truncated {
		t.Fatal(d, err)
	}
	for _, line := range strings.Split(d.Patch, "\n") {
		if strings.HasPrefix(line, "diff --git a/other") || strings.HasPrefix(line, "-safe") {
			t.Fatalf("file content passed for a header:\n%s", d.Patch)
		}
	}
	run("-C", dest, "add", "-A")
	staged := run("-C", dest, "diff", "--cached", "--no-ext-diff", "--no-color", head)
	var kept []string
	for _, line := range strings.Split(staged, "\n") {
		if !strings.HasPrefix(line, "index ") {
			kept = append(kept, line)
		}
	}
	if want := strings.Join(kept, "\n"); strings.TrimSpace(d.Patch) != strings.TrimSpace(want) {
		t.Fatalf("got:\n%s\nwant:\n%s", d.Patch, want)
	}
}

func TestTruncatedContentIsNotReviewed(t *testing.T) {
	root, head, _ := sample(t)
	ctx := t.Context()
	dest := filepath.Join(filepath.Dir(root), "review")
	if _, err := Prepare(ctx, root, "main", head, "update/large", dest); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dest, "large")
	if err := os.WriteFile(file, []byte(strings.Repeat("a", 330000)), 0600); err != nil {
		t.Fatal(err)
	}
	d, err := Review(ctx, dest, head)
	if err != nil || !d.Truncated {
		t.Fatal("partial preview treated as complete", err)
	}
	if _, err := Commit(ctx, dest, head, d.Digest, "Large"); err == nil {
		t.Fatal("unreviewed content committed")
	}
	if err := os.WriteFile(file, []byte(strings.Repeat("a", 330000)+"b"), 0600); err != nil {
		t.Fatal(err)
	}
	change, err := Review(ctx, dest, head)
	if err != nil || d.Patch != change.Patch || d.Digest == change.Digest {
		t.Fatal("missing tail in fingerprint")
	}
}

func TestGitHubScope(t *testing.T) {
	for _, v := range []string{"https://secret@github.com/a/b", "https://github.com.evil/a/b", "git@github.com:a/b?c=d", "ssh://git@github.com:22/a/b", "https://github.com/a/..", "https://github.com/a/%2fb", "https://github.com/org/a.git.git", "git@github.com:org/repo\n"} {
		if githubIdentity(v) != "" {
			t.Fatal("unexpected origin", v)
		}
	}
	root, _, run := sample(t)
	ctx := t.Context()
	run("remote", "add", "origin", "git@github.com:Example/Project.git")
	run("config", "remote.origin.pushurl", "https://github.com/example/project")
	if s, err := GitHubScope(ctx, root); err != nil || s != "example/project" {
		t.Fatal(s, err)
	}
	run("config", "remote.origin.pushurl", "https://github.com/example/wrong")
	if _, err := GitHubScope(ctx, root); err == nil {
		t.Fatal("different push target")
	}
	run("config", "--unset", "remote.origin.pushurl")
	run("config", "url.https://example.org/.insteadOf", "git@github.com:")
	if _, err := GitHubScope(ctx, root); err == nil {
		t.Fatal("rewritten remote")
	}
}
