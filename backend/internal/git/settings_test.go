package git

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// The tests do not depend on the Git settings of the person who runs them.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "lfs" {
		filter(os.Args[2])
		return
	}
	home, err := os.MkdirTemp("", "git-home-")
	if err != nil {
		panic(err)
	}
	os.Setenv("HOME", home)
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

// Tools that add worktrees and partial checkouts turn this extension on.
func TestSettingsOfOneWorktree(t *testing.T) {
	gittest.Full(t)
	root, head, run := sample(t)
	ctx := t.Context()
	run("config", "extensions.worktreeConfig", "true")
	run("config", "--worktree", "core.sparseCheckout", "false")
	if r, err := Inspect(ctx, root); err != nil || r.Branch != "main" {
		t.Fatal(r, err)
	}
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(ctx, root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	if _, err := Review(ctx, dest, head); err != nil {
		t.Fatal(err)
	}
	run("-C", dest, "config", "--worktree", "filter.hostile.clean", "bad")
	if _, err := Inspect(ctx, dest); err == nil {
		t.Fatal("accepted a program from the settings of one worktree")
	}
	if _, err := Inspect(ctx, root); err != nil {
		t.Fatal("the settings of another worktree count", err)
	}
}

// Git LFS starts these programs for each file that it reads or writes.
func TestExtensionsOfGitLFSFromARepositoryAreRefused(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	run("config", "lfs.extension.mine.clean", "touch mark")
	if _, err := Inspect(t.Context(), root); err != risky {
		t.Fatal(err)
	}
}

// Git starts these hooks even where the folder of hooks is turned off.
func TestHooksFromTheSettingsOfARepositoryAreRefused(t *testing.T) {
	root, head, run := sample(t)
	mark := filepath.Join(filepath.Dir(root), "ran")
	run("config", "hook.mine.event", "post-checkout")
	run("config", "hook.mine.command", "touch '"+mark+"'")
	if _, err := Inspect(t.Context(), root); err == nil {
		t.Error("accepted")
	}
	if _, err := Prepare(t.Context(), root, "main", head, "update/test", filepath.Join(filepath.Dir(root), "run")); err == nil {
		t.Error("prepared")
	}
	if _, err := os.Stat(mark); err == nil {
		t.Error("the hook ran")
	}
}

// person replaces the Git settings of the person who runs the tests.
func person(t *testing.T, text string) string {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".gitconfig"), []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	return home
}

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}

// The person's own Git reads the same files the same way in a terminal.
func TestThePersonsSettingsForFiles(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	ctx := t.Context()
	run("config", "--unset", "user.name")
	run("config", "--unset", "user.email")
	home := person(t, "[user]\n\tname = Somebody\n[includeIf \"gitdir:"+filepath.Dir(root)+"/\"]\n\tpath = work\n[core]\n\texcludesFile = ~/ignored\n"+
		"[filter \"shout\"]\n\tclean = tr a-z A-Z\n\tsmudge = tr A-Z a-z\n\trequired\n")
	write(t, filepath.Join(home, "work"), "[user]\n\temail = work@example.org\n")
	write(t, filepath.Join(home, "ignored"), "*.tmp\n")
	write(t, filepath.Join(root, ".gitattributes"), "*.txt filter=shout\n")
	write(t, filepath.Join(root, "a.txt"), "hello\n")
	write(t, filepath.Join(root, "own.tmp"), "mine\n")
	r, err := Inspect(ctx, root)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "-A"}, {"-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "-m", "files"}} {
		if _, err := r.command(ctx, args...); err != nil {
			t.Fatal(args, err)
		}
	}
	if stored := run("show", "HEAD:a.txt"); stored != "HELLO" {
		t.Fatal("the filter did not run", stored)
	}
	if r, err = Inspect(ctx, root); err != nil || r.Dirty {
		t.Fatal("ignored files count as changes", r, err)
	}
	head := r.Head
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(ctx, root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	Settle(ctx, dest)
	if text, err := os.ReadFile(filepath.Join(dest, "a.txt")); err != nil || string(text) != "hello\n" {
		t.Fatalf("a new checkout holds the stored form: %q %v", text, err)
	}
	write(t, filepath.Join(dest, "a.txt"), "hello world\n")
	d, err := Review(ctx, dest, head)
	if err != nil || !strings.Contains(d.Patch, "+HELLO WORLD") {
		t.Fatal(d.Patch, err)
	}
	commit, err := Commit(ctx, dest, head, d.Digest, "Greet")
	if err != nil {
		t.Fatal(err)
	}
	if by := run("log", "-1", "--format=%an <%ae>", commit); by != "Somebody <work@example.org>" {
		t.Fatal(by)
	}
	if stored := run("show", commit+":a.txt"); stored != "HELLO WORLD" {
		t.Fatal(stored)
	}
	if r, err = Inspect(ctx, dest); err != nil {
		t.Fatal(err)
	}
	if _, err := r.command(ctx, "switch", "--detach", "main"); err != nil {
		t.Fatal(err)
	}
	if r, err = goBack(ctx, dest, "update/test"); err != nil || r.Branch != "update/test" || r.Dirty {
		t.Fatalf("%+v %v", r, err)
	}
	if text, err := os.ReadFile(filepath.Join(dest, "a.txt")); err != nil || string(text) != "hello world\n" {
		t.Fatalf("%q %v", text, err)
	}
}

// Neither the person's settings nor harmless ones of the repository start a
// program or change what GateRook reads.
func TestNothingElseOfTheSettingsTakesPart(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	ctx := t.Context()
	mark := filepath.Join(filepath.Dir(root), "ran")
	touch := "touch '" + mark + "'"
	var text strings.Builder
	for _, event := range []string{"post-checkout", "post-index-change", "reference-transaction", "post-merge", "pre-commit", "pre-auto-gc"} {
		text.WriteString("[hook \"mine-" + event + "\"]\n\tevent = " + event + "\n\tcommand = " + touch + "\n")
	}
	hooks := filepath.Join(filepath.Dir(root), "hooks")
	if err := os.Mkdir(hooks, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"post-checkout", "reference-transaction", "post-merge"} {
		if err := os.WriteFile(filepath.Join(hooks, name), []byte("#!/bin/sh\n"+touch+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	person(t, text.String()+"[core]\n\thooksPath = "+hooks+"\n\tfsmonitor = "+touch+"\n\tpager = "+touch+"\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = "+touch+"\n"+
		"[credential]\n\thelper = \"!"+touch+"\"\n[diff]\n\tnoprefix = true\n\tcontext = 0\n\texternal = "+touch+"\n[color]\n\tui = always\n[merge]\n\tff = false\n\tverifySignatures = true\n[status]\n\tshowUntrackedFiles = no\n")
	run("config", "core.sshCommand", touch)
	run("config", "diff.noprefix", "true")
	run("config", "diff.mnemonicPrefix", "true")
	write(t, filepath.Join(root, "a"), "1\n2\n3\n4\n5\n")
	run("add", "a")
	run("commit", "-m", "a")
	head := run("rev-parse", "HEAD")
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(ctx, root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dest, "a"), "1\n2\nthree\n4\n5\n")
	write(t, filepath.Join(dest, "b"), "new\n")
	r, err := Inspect(ctx, dest)
	if err != nil || !r.Dirty {
		t.Fatal(r, err)
	}
	d, err := Review(ctx, dest, head)
	if err != nil || !strings.HasPrefix(d.Patch, "diff --git a/a b/a\n") || !strings.Contains(d.Patch, "\n 2\n-3\n+three\n 4\n") || !strings.Contains(d.Patch, "diff --git a/b b/b\n") {
		t.Fatal(d.Patch, err)
	}
	if _, err := Commit(ctx, dest, head, d.Digest, "Work"); err != nil {
		t.Fatal(err)
	}
	// Back from a commit without the work, and from one that goes on from it.
	for _, args := range [][]string{{"main"}, {"update/test"}} {
		if _, err := command(ctx, dest, append([]string{"switch", "--detach"}, args...)...); err != nil {
			t.Fatal(err)
		}
		if r, err = goBack(ctx, dest, "update/test"); err != nil || r.Branch != "update/test" {
			t.Fatalf("%+v %v", r, err)
		}
	}
	if _, err := os.Stat(mark); err == nil {
		t.Fatal("a program of the settings ran")
	}
}

func TestTheRepositoryOverridesThePerson(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	person(t, "[core]\n\tautocrlf = input\n[user]\n\tname = Somebody\n\temail = somebody@example.org\n")
	run("config", "core.autocrlf", "false")
	r, err := Inspect(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{"core.autocrlf": "false", "user.name": "Test", "user.email": "test@example.org"} {
		if got, err := r.command(t.Context(), "config", "--get", key); err != nil || strings.TrimSpace(got) != want {
			t.Fatal(key, got, err)
		}
	}
}

func TestLayoutsOfARepository(t *testing.T) {
	gittest.Full(t)
	root, head, run := sample(t)
	ctx := t.Context()
	moved := filepath.Join(filepath.Dir(root), "moved")
	run("worktree", "add", "-b", "other", moved)
	// Git writes relative links between worktrees when a person asks for them.
	run("config", "core.repositoryFormatVersion", "1")
	run("config", "extensions.relativeWorktrees", "true")
	write(t, filepath.Join(root, ".git", "worktrees", "moved", "gitdir"), "../../../../moved/.git\n")
	write(t, filepath.Join(moved, ".git"), "gitdir: ../main/.git/worktrees/moved\n")
	if r, err := Inspect(ctx, moved); err != nil || r.Branch != "other" || r.Head != head {
		t.Fatal(r, err)
	}
	// A worktree that says it belongs to another folder is not trusted.
	write(t, filepath.Join(root, ".git", "worktrees", "moved", "gitdir"), "../../../../elsewhere/.git\n")
	if r, err := Inspect(ctx, moved); err == nil {
		t.Fatal(r)
	}
	run("switch", "--detach")
	r, err := Inspect(ctx, root)
	if err != nil || r.Branch != "" || r.Head != head {
		t.Fatal(r, err)
	}
	if _, err := Prepare(ctx, root, "main", head, "update/test", filepath.Join(filepath.Dir(root), "run")); err != nil {
		t.Fatal("a detached project folder has branches to start from", err)
	}
}
