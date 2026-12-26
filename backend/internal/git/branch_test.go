package git

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// agent is a repository with the folder of a run. Its commands are a minute apart from each
// other, because Git keeps only the second in which a branch moved.
type agent struct {
	*testing.T
	root, run, base string
	clock           int64
}

func newAgent(t *testing.T) *agent {
	t.Helper()
	gittest.Full(t)
	t.Parallel()
	root, _, _ := sample(t)
	a := &agent{T: t, root: root, run: filepath.Join(filepath.Dir(root), "run"), clock: 1_800_000_000}
	a.base = a.commit(root, "shared", "base\n")
	if _, err := Prepare(t.Context(), root, "main", a.base, "update/test", a.run); err != nil {
		t.Fatal(err)
	}
	return a
}

func (a *agent) try(dir string, args ...string) (string, error) {
	a.clock += 60
	cmd := exec.CommandContext(a.Context(), "/usr/bin/git", args...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_EDITOR=:", fmt.Sprintf("GIT_COMMITTER_DATE=@%d +0000", a.clock)}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func (a *agent) git(dir string, args ...string) string {
	a.Helper()
	out, err := a.try(dir, args...)
	if err != nil {
		a.Fatal(args, err, out)
	}
	return out
}

func (a *agent) commit(dir, name, text string) string {
	a.Helper()
	write(a.T, filepath.Join(dir, name), text)
	a.git(dir, "add", name)
	a.git(dir, "commit", "-m", name)
	return a.git(dir, "rev-parse", "HEAD")
}

// goBack looks at a checkout and brings it back to a branch, as the workspace does.
func goBack(ctx context.Context, root, branch string) (Repository, error) {
	r, err := Inspect(ctx, root)
	if err != nil {
		return r, err
	}
	return r.Return(ctx, branch)
}

func TestReturnToTheBranchOfARun(t *testing.T) {
	// Each of these starts with one commit on the branch, and returns the one that the branch
	// has to have afterwards.
	for name, leave := range map[string]func(*agent) (head string){
		"the same commit": func(a *agent) string {
			a.git(a.run, "switch", "--detach")
			return a.git(a.run, "rev-parse", "HEAD")
		},
		"a later commit with open changes": func(a *agent) string {
			a.git(a.run, "switch", "--detach")
			head := a.commit(a.run, "more", "more\n")
			write(a.T, filepath.Join(a.run, "staged"), "staged\n")
			a.git(a.run, "add", "staged")
			write(a.T, filepath.Join(a.run, "work"), "being edited\n")
			write(a.T, filepath.Join(a.run, "new"), "new\n")
			return head
		},
		"a branch of its own": func(a *agent) string {
			a.git(a.run, "switch", "-c", "elsewhere")
			return a.commit(a.run, "more", "more\n")
		},
		"a merge on the commit of main": func(a *agent) string {
			a.commit(a.root, "other", "theirs\n")
			a.git(a.run, "switch", "--detach", "main")
			a.git(a.run, "merge", "--no-edit", "update/test")
			return a.git(a.run, "rev-parse", "HEAD")
		},
		"a branch that was deleted": func(a *agent) string {
			a.git(a.run, "switch", "--detach")
			a.git(a.run, "branch", "-D", "update/test")
			return a.git(a.run, "rev-parse", "HEAD")
		},
	} {
		t.Run(name, func(t *testing.T) {
			a := newAgent(t)
			a.commit(a.run, "work", "done\n")
			head := leave(a)
			main, files := Tip(t.Context(), a.root, "main"), a.git(a.run, "status", "--porcelain")
			r, err := goBack(t.Context(), a.run, "update/test")
			if err != nil || r.Branch != "update/test" || r.Head != head || a.git(a.run, "branch", "--show-current") != "update/test" {
				t.Fatalf("%+v %v", r, err)
			}
			if now := a.git(a.run, "status", "--porcelain"); now != files || Tip(t.Context(), a.root, "main") != main {
				t.Fatalf("changed something else: %q, before %q", now, files)
			}
		})
	}
	t.Run("a commit without the work", func(t *testing.T) {
		a := newAgent(t)
		work := a.commit(a.run, "work", "done\n")
		a.git(a.run, "switch", "--detach", "main")
		if r, err := goBack(t.Context(), a.run, "update/test"); err != nil || r.Branch != "update/test" || r.Head != work || r.Dirty {
			t.Fatalf("%+v %v", r, err)
		}
	})

	for name, leave := range map[string]func(*agent){
		"open changes on another commit": func(a *agent) {
			a.git(a.run, "switch", "--detach", "main")
			write(a.T, filepath.Join(a.run, "shared"), "being edited\n")
		},
		"commits that nothing else has": func(a *agent) {
			a.git(a.run, "switch", "--detach", "main")
			a.commit(a.run, "loose", "loose\n")
		},
		"a merge that waits": func(a *agent) {
			a.commit(a.root, "work", "theirs\n")
			a.git(a.run, "switch", "--detach")
			if out, err := a.try(a.run, "merge", "main"); err == nil {
				a.Fatal("no conflict", out)
			}
		},
		"a rebase that waits": func(a *agent) {
			a.commit(a.root, "work", "theirs\n")
			if out, err := a.try(a.run, "rebase", "main"); err == nil {
				a.Fatal("no conflict", out)
			}
		},
		"a branch that is open in another folder": func(a *agent) {
			a.git(a.run, "switch", "--detach")
			a.git(a.root, "switch", "update/test")
		},
		"a branch that another folder rebases": func(a *agent) {
			a.commit(a.root, "work", "theirs\n")
			a.git(a.run, "switch", "--detach")
			other := filepath.Join(filepath.Dir(a.root), "other")
			a.git(a.root, "worktree", "add", other, "update/test")
			if out, err := a.try(other, "rebase", "main"); err == nil {
				a.Fatal("no conflict", out)
			}
		},
		"a branch that another folder bisects": func(a *agent) {
			a.commit(a.run, "more", "more\n")
			a.git(a.run, "switch", "--detach")
			other := filepath.Join(filepath.Dir(a.root), "other")
			a.git(a.root, "worktree", "add", other, "update/test")
			a.git(other, "bisect", "start", "update/test", "main")
		},
		"an alias of another branch": func(a *agent) {
			a.git(a.run, "switch", "--detach")
			a.git(a.run, "branch", "-D", "update/test")
			a.git(a.run, "symbolic-ref", "refs/heads/update/test", "refs/heads/main")
		},
	} {
		t.Run("stays for "+name, func(t *testing.T) {
			a := newAgent(t)
			a.commit(a.run, "work", "done\n")
			leave(a)
			state := func() string {
				return a.git(a.run, "rev-parse", "HEAD") + a.git(a.run, "status", "--porcelain=v2", "--branch") + a.git(a.root, "for-each-ref")
			}
			before := state()
			if r, err := goBack(t.Context(), a.run, "update/test"); err != nil || r.Branch != "" {
				t.Fatalf("%+v %v", r, err)
			}
			if after := state(); after != before {
				t.Fatal("changed something", before, after)
			}
		})
	}
}

func TestWhichBranchHasTheWork(t *testing.T) {
	merge := func(a *agent) { a.git(a.root, "merge", "--no-edit", "update/test") }
	for name, test := range map[string]struct {
		// What happens after the first commit of the run, and the branch that has the work then.
		do   func(*agent)
		want string
		// Whether that branch had newer work before.
		newer bool
	}{
		"nobody merged it": {do: func(*agent) {}},
		"main moved on to it": {do: func(a *agent) {
			a.git(a.root, "merge", "--ff-only", "update/test")
		}, want: "main"},
		"main got a merge commit": {do: func(a *agent) {
			a.commit(a.root, "other", "theirs\n")
			merge(a)
		}, want: "main", newer: true},
		"the run took over main first": {do: func(a *agent) {
			a.commit(a.root, "other", "theirs\n")
			a.git(a.run, "merge", "--no-edit", "main")
			a.git(a.root, "merge", "--ff-only", "update/test")
		}, want: "main", newer: true},
		"it was merged on the commit of main": {do: func(a *agent) {
			a.commit(a.root, "other", "theirs\n")
			a.git(a.run, "switch", "--detach", "main")
			a.git(a.run, "merge", "--no-edit", "update/test")
			a.git(a.root, "merge", "--ff-only", a.git(a.run, "rev-parse", "HEAD"))
		}, want: "main", newer: true},
		"main went on after the merge": {do: func(a *agent) {
			merge(a)
			a.commit(a.root, "later", "theirs\n")
		}, want: "main"},
		"another branch has it": {do: func(a *agent) {
			a.git(a.root, "branch", "develop")
			a.git(a.run, "fetch", ".", "update/test:develop")
		}, want: "develop"},
		"main comes before the others": {do: func(a *agent) {
			a.git(a.root, "branch", "develop")
			merge(a)
			a.git(a.run, "fetch", ".", "update/test:develop")
		}, want: "main"},
		"a branch was made from it": {do: func(a *agent) {
			a.git(a.root, "branch", "copy", "update/test")
		}},
		"another run was made from it": {do: func(a *agent) {
			a.git(a.root, "branch", "update/next")
			a.git(a.run, "fetch", ".", "update/test:update/next")
		}},
		"the run went on after the merge": {do: func(a *agent) {
			merge(a)
			a.commit(a.run, "more", "more\n")
		}},
	} {
		t.Run(name, func(t *testing.T) {
			a := newAgent(t)
			a.commit(a.run, "work", "done\n")
			test.do(a)
			r, err := Inspect(t.Context(), a.run)
			if err != nil {
				t.Fatal(err)
			}
			branch, before := r.MergedInto(t.Context(), "main")
			if branch != test.want {
				t.Fatalf("%q, want %q", branch, test.want)
			}
			had := a.base
			if test.newer {
				had = a.git(a.root, "log", "-1", "--format=%H", "--", "other")
			}
			if branch != "" && before != had {
				t.Fatal("another commit before the merge", before, had)
			}
		})
	}
	t.Run("the run only took over the work of others", func(t *testing.T) {
		a := newAgent(t)
		a.commit(a.root, "other", "theirs\n")
		a.git(a.run, "merge", "--ff-only", "main")
		r, err := Inspect(t.Context(), a.run)
		if err != nil {
			t.Fatal(err)
		}
		if branch, _ := r.MergedInto(t.Context(), "main"); branch != "" {
			t.Fatal(branch)
		}
	})
	t.Run("Git keeps no list of moves", func(t *testing.T) {
		a := newAgent(t)
		a.commit(a.run, "work", "done\n")
		merge(a)
		if err := os.RemoveAll(filepath.Join(a.root, ".git", "logs")); err != nil {
			t.Fatal(err)
		}
		r, err := Inspect(t.Context(), a.run)
		if err != nil {
			t.Fatal(err)
		}
		if branch, before := r.MergedInto(t.Context(), "main"); branch != "" || before != "" {
			t.Fatal(branch, before)
		}
	})
}
