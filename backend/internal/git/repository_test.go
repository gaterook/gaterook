package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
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
	if _, err := Prepare(ctx, root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	repo, err := Inspect(ctx, dest)
	if err != nil || repo.Branch != "update/test" || repo.Dirty {
		t.Fatalf("unexpected checkout: %+v %v", repo, err)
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
	if _, err := Merge(ctx, root, dest, head, now.Digest, "main"); err == nil {
		t.Fatal("dirty merge")
	}
	if _, err := command(ctx, dest, "add", "file"); err != nil {
		t.Fatal(err)
	}
	if _, err := command(ctx, dest, "commit", "-m", "file"); err != nil {
		t.Fatal(err)
	}
	if _, err := Merge(ctx, root, dest, head, now.Digest, "main"); err == nil {
		t.Fatal("stale merge")
	}
	committed, err := Review(ctx, dest, head)
	if err != nil {
		t.Fatal(err)
	}
	merged, err := Merge(ctx, root, dest, head, committed.Digest, "main")
	if err != nil || merged == head {
		t.Fatal(merged, err)
	}
}

func TestDiscardTakesBackAWorktreeButNoCommit(t *testing.T) {
	gittest.Full(t)
	root, head, run := sample(t)
	dest := filepath.Join(filepath.Dir(root), "run")
	attempt := func(use func()) (kept bool, branches string) {
		t.Helper()
		if _, err := Prepare(t.Context(), root, "main", head, "update/test", dest); err != nil {
			t.Fatal(err)
		}
		use()
		Discard(t.Context(), root, "update/test", head, dest)
		_, err := os.Lstat(dest)
		return !os.IsNotExist(err), run("branch", "--format=%(refname:short)")
	}
	if kept, branches := attempt(func() {}); kept || branches != "main" {
		t.Fatal("left something behind", kept, branches)
	}
	kept, branches := attempt(func() {
		if _, err := command(t.Context(), dest, "commit", "--allow-empty", "-m", "work"); err != nil {
			t.Fatal(err)
		}
	})
	if kept || branches != "main\nupdate/test" {
		t.Fatal("lost a commit", kept, branches)
	}
	run("branch", "-D", "update/test")

	// The repository asks for other line endings than this file has had since before.
	for _, file := range [][2]string{{"text.txt", "one\r\ntwo\r\n"}, {".gitattributes", "*.txt text\n"}} {
		if err := os.WriteFile(filepath.Join(root, file[0]), []byte(file[1]), 0600); err != nil {
			t.Fatal(err)
		}
		run("-c", "core.autocrlf=false", "add", file[0])
		run("commit", "-m", file[0])
	}
	head = run("rev-parse", "HEAD")
	kept, branches = attempt(func() {
		// Git reads a file again only when its time differs from the recorded one, or is as new as the index.
		if err := os.Chtimes(filepath.Join(dest, "text.txt"), time.Time{}, time.Now().Add(-time.Hour)); err != nil {
			t.Fatal(err)
		}
		if changed, err := command(t.Context(), dest, "status", "--porcelain"); err != nil || changed != " M text.txt\n" {
			t.Fatalf("%q %v", changed, err)
		}
	})
	if kept || branches != "main" {
		t.Fatal("left a worktree that Git calls changed", kept, branches)
	}
}

// Git trusts the recorded state of a file only when its index is newer.
func TestASettledWorktreeIsOlderThanItsIndex(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	if err := os.WriteFile(filepath.Join(root, "file"), []byte("text"), 0600); err != nil {
		t.Fatal(err)
	}
	run("add", "file")
	run("commit", "-m", "file")
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(t.Context(), root, "main", run("rev-parse", "HEAD"), "update/test", dest); err != nil {
		t.Fatal(err)
	}
	second := func(path string) int64 {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.ModTime().Unix()
	}
	Settle(t.Context(), dest)
	if file, index := second(filepath.Join(dest, "file")), second(filepath.Join(root, ".git/worktrees/run/index")); index <= file {
		t.Fatal("each command compares the content again", file, index)
	}
	if r, err := Inspect(t.Context(), dest); err != nil || r.Dirty {
		t.Fatal(r, err)
	}
	// A stop does not wait for it.
	stopped, stop := context.WithCancel(t.Context())
	stop()
	before := second(filepath.Join(root, ".git/worktrees/run/index"))
	Settle(stopped, dest)
	if second(filepath.Join(root, ".git/worktrees/run/index")) != before {
		t.Fatal("a stopped run changed its index")
	}
}

func TestWhatTwoHistoriesShare(t *testing.T) {
	gittest.Full(t)
	root, base, run := sample(t)
	ctx := t.Context()
	commit := func(message string) string {
		run("commit", "--allow-empty", "-m", message)
		return run("rev-parse", "HEAD")
	}
	commit("one")
	two := commit("two")
	run("switch", "-c", "other", base)
	other := commit("other")
	if fork, err := Fork(ctx, root, two, other); err != nil || fork != base {
		t.Fatal(fork, err)
	}
	for _, tc := range []struct {
		tip, other string
		missing    int
	}{{two, base, 2}, {two, other, 2}, {other, two, 1}, {base, two, 0}, {two, two, 0}} {
		if n, err := Missing(ctx, root, tc.tip, tc.other); err != nil || n != tc.missing {
			t.Fatal(tc, n, err)
		}
		if Holds(ctx, root, tc.other, tc.tip) != (tc.missing == 0) {
			t.Fatal(tc)
		}
	}
	for commit, want := range map[string]bool{base: false, other: false, two: true, strings.Repeat("a", 40): true} {
		if Lacks(ctx, root, commit) != want || Lacks(ctx, t.TempDir(), commit) {
			t.Fatal(commit)
		}
	}
	for _, name := range []string{"", "main", "--all", strings.Repeat("a", 40)} {
		if _, err := Missing(ctx, root, name, two); err == nil || Holds(ctx, root, two, name) || Holds(ctx, root, name, two) {
			t.Fatal("accepted", name)
		}
		// What nobody knows here says nothing about the history, so all of it counts.
		if n, err := Missing(ctx, root, two, name); err != nil || n != 3 {
			t.Fatal(name, n, err)
		}
		if n, err := Missing(ctx, root, two, name, other, two); err != nil || n != 2 {
			t.Fatal("the first known one decides", name, n, err)
		}
		if _, err := Fork(ctx, root, two, name); err == nil {
			t.Fatal("accepted", name)
		}
	}
}

func TestWhatTheLastFetchFound(t *testing.T) {
	gittest.Full(t)
	root, base, run := sample(t)
	run("update-ref", "refs/remotes/origin/main", base)
	run("branch", "local", base)
	for branch, want := range map[string]string{"main": base, "local": "", "": "", "../../heads/local": ""} {
		if got := Fetched(t.Context(), root, branch); got != want {
			t.Error(branch, got)
		}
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

// An editor can stage a file by itself. Whoever staged it decides about it,
// so the refusal has a code that the page explains.
func TestCommitLeavesStagedChangesAlone(t *testing.T) {
	gittest.Full(t)
	root, head, _ := sample(t)
	ctx := t.Context()
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(ctx, root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dest, "readme.md"), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		args []string
		want string
	}{
		{[]string{"add", "readme.md"}, "CHANGES_STAGED"},
		{[]string{"reset", "--quiet"}, ""},
	} {
		if _, err := command(ctx, dest, step.args...); err != nil {
			t.Fatal(err)
		}
		d, err := Review(ctx, dest, head)
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		if _, err := Commit(ctx, dest, head, d.Digest, "Edit"); err != nil {
			got = err.Error()
		}
		if got != step.want {
			t.Fatalf("after git %v: %q, not %q", step.args, got, step.want)
		}
	}
}

// The preview must read like the patch Git writes once the same files are staged.
func TestUntrackedFilesReadLikeAPatch(t *testing.T) {
	gittest.Full(t)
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
	gittest.Full(t)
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
	gittest.Full(t)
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

// Each case merges one reviewed commit, which adds the file "work" on top of base.
func TestMergeIntoLocalBranches(t *testing.T) {
	gittest.Full(t)
	type fixture struct {
		root, base, work, digest string
		run                      func(...string) string
		write                    func(name, text string)
	}
	prepare := func(t *testing.T) fixture {
		t.Parallel()
		root, _, run := sample(t)
		write := func(name, text string) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0600); err != nil {
				t.Fatal(err)
			}
		}
		write("shared", "base\n")
		run("add", "shared")
		run("commit", "-m", "shared")
		f := fixture{root: root, base: run("rev-parse", "HEAD"), work: filepath.Join(filepath.Dir(root), "run"), run: run, write: write}
		if _, err := Prepare(t.Context(), root, "main", f.base, "update/test", f.work); err != nil {
			t.Fatal(err)
		}
		for name, text := range map[string]string{"work": "done\n", "shared": "changed\n"} {
			if err := os.WriteFile(filepath.Join(f.work, name), []byte(text), 0600); err != nil {
				t.Fatal(err)
			}
		}
		draft, err := Review(t.Context(), f.work, f.base)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Commit(t.Context(), f.work, f.base, draft.Digest, "Work"); err != nil {
			t.Fatal(err)
		}
		done, err := Review(t.Context(), f.work, f.base)
		if err != nil {
			t.Fatal(err)
		}
		f.digest = done.Digest
		return f
	}
	// advance adds a commit to a branch without leaving it checked out.
	advance := func(f fixture, branch, name, text string) {
		f.run("switch", "-c", branch)
		f.write(name, text)
		f.run("add", name)
		f.run("commit", "-m", name)
		f.run("switch", "main")
	}
	refs := func(f fixture) string {
		return f.run("for-each-ref") + f.run("status", "--porcelain", "--ignored")
	}
	// elsewhere opens a branch in another folder and starts something there that leaves the branch for now.
	elsewhere := func(t *testing.T, f fixture, branch string, args ...string) {
		folder := filepath.Join(filepath.Dir(f.root), "elsewhere")
		f.run("worktree", "add", folder, branch)
		_, _ = command(t.Context(), folder, args...)
		if list := f.run("worktree", "list", "--porcelain"); strings.Contains(list, "refs/heads/"+branch) {
			t.Fatal("the folder did not leave its branch", list)
		}
	}

	t.Run("moves a branch that has no newer work", func(t *testing.T) {
		f := prepare(t)
		f.run("branch", "develop")
		f.write("shared", "being edited in the project folder\n")
		merged, err := Merge(t.Context(), f.root, f.work, f.base, f.digest, "develop")
		if err != nil || merged != f.run("rev-parse", "update/test") || merged != f.run("rev-parse", "develop") {
			t.Fatal(merged, err)
		}
		if f.run("rev-parse", "HEAD") != f.base || f.run("status", "--porcelain") != "M shared" {
			t.Fatal("the project folder changed")
		}
		again, err := Merge(t.Context(), f.root, f.work, f.base, f.digest, "develop")
		if err != nil || again != merged {
			t.Fatal("a branch that has the work already", again, err)
		}
	})
	t.Run("adds a merge commit to a branch with newer work", func(t *testing.T) {
		f := prepare(t)
		advance(f, "develop", "other", "theirs\n")
		before := f.run("rev-parse", "develop")
		merged, err := Merge(t.Context(), f.root, f.work, f.base, f.digest, "develop")
		if err != nil || merged != f.run("rev-parse", "develop") {
			t.Fatal(merged, err)
		}
		if parents := f.run("log", "-1", "--format=%P %an %s", "develop"); parents != before+" "+f.run("rev-parse", "update/test")+" Test Merge branch 'update/test' into develop" {
			t.Fatal(parents)
		}
		if f.run("show", "develop:other") != "theirs" || f.run("show", "develop:work") != "done" || f.run("show", "develop:shared") != "changed" {
			t.Fatal("a side is missing")
		}
		if f.run("rev-parse", "HEAD") != f.base || f.run("status", "--porcelain") != "" {
			t.Fatal("the project folder changed")
		}
	})
	t.Run("updates the project folder with its own branch", func(t *testing.T) {
		f := prepare(t)
		f.write("other", "theirs\n")
		f.run("add", "other")
		f.run("commit", "-m", "other")
		f.write("notes", "not in Git\n")
		merged, err := Merge(t.Context(), f.root, f.work, f.base, f.digest, "main")
		if err != nil || merged != f.run("rev-parse", "HEAD") || f.run("status", "--porcelain") != "?? notes" {
			t.Fatal(merged, err, f.run("status", "--porcelain"))
		}
		if text, err := os.ReadFile(filepath.Join(f.root, "work")); err != nil || string(text) != "done\n" {
			t.Fatal("the files were not updated", err)
		}
	})
	for name, test := range map[string]struct {
		branch  string
		want    error
		arrange func(*testing.T, fixture)
	}{
		"conflicting changes":          {"develop", conflict, func(t *testing.T, f fixture) { advance(f, "develop", "shared", "theirs\n") }},
		"a branch from before the run": {"old", behind, func(t *testing.T, f fixture) { f.run("branch", "old", f.base+"~1") }},
		"edits in the project folder":  {"main", dirty, func(t *testing.T, f fixture) { f.write("shared", "edited\n") }},
		"an unknown file in the way":   {"main", dirty, func(t *testing.T, f fixture) { f.write("work", "mine\n") }},
		"an ignored file in the way": {"main", dirty, func(t *testing.T, f fixture) {
			f.write(".git/info/exclude", "work\n")
			f.write("work", "mine\n")
		}},
		"a branch open in another folder": {"develop", open, func(t *testing.T, f fixture) {
			f.run("worktree", "add", "-b", "develop", filepath.Join(filepath.Dir(f.root), "elsewhere"))
		}},
		"a branch that another folder rebases": {"develop", open, func(t *testing.T, f fixture) {
			advance(f, "develop", "other", "theirs\n")
			advance(f, "next", "other", "ours\n")
			elsewhere(t, f, "develop", "rebase", "next")
		}},
		"a branch that another folder bisects": {"develop", open, func(t *testing.T, f fixture) {
			advance(f, "develop", "one", "1\n")
			f.run("switch", "develop")
			f.run("commit", "--allow-empty", "-m", "two")
			f.run("switch", "main")
			elsewhere(t, f, "develop", "bisect", "start", "develop", "main")
		}},
		"an alias of another branch": {"alias", open, func(t *testing.T, f fixture) { f.run("symbolic-ref", "refs/heads/alias", "refs/heads/main") }},
		"no author for a merge commit": {"develop", unsigned, func(t *testing.T, f fixture) {
			advance(f, "develop", "other", "theirs\n")
			f.run("config", "user.email", "<nobody>")
		}},
	} {
		t.Run("refuses "+name, func(t *testing.T) {
			f := prepare(t)
			test.arrange(t, f)
			before := refs(f)
			mine, _ := os.ReadFile(filepath.Join(f.root, "work"))
			if _, err := Merge(t.Context(), f.root, f.work, f.base, f.digest, test.branch); err != test.want {
				t.Fatal(err)
			}
			if after := refs(f); after != before {
				t.Fatal("a refused merge changed something", before, after)
			}
			if text, _ := os.ReadFile(filepath.Join(f.root, "work")); string(text) != string(mine) {
				t.Fatalf("a refused merge replaced a file with %q", text)
			}
		})
	}
	t.Run("refuses another review and anything but a local branch", func(t *testing.T) {
		f := prepare(t)
		before := refs(f)
		if _, err := Merge(t.Context(), f.root, f.work, f.base, strings.Repeat("0", 64), "main"); err != stale {
			t.Fatal(err)
		}
		for _, name := range []string{"update/test", "refs/heads/main", "HEAD", "--detach", "", "missing"} {
			if _, err := Merge(t.Context(), f.root, f.work, f.base, f.digest, name); err != stale {
				t.Fatalf("%q: %v", name, err)
			}
		}
		if after := refs(f); after != before {
			t.Fatal("a refused merge changed something", before, after)
		}
	})
}
