package git

import (
	"context"
	"os"
	"path/filepath"
)

// A release leaves from exactly one commit, whatever the folder of the developer has at that
// moment. So its commands run in a clean checkout of their own that lives as long as they do.

// Checkout makes a worktree at a commit, on no branch.
func Checkout(ctx context.Context, root, commit, destination string) error {
	writers.Lock()
	defer writers.Unlock()
	r, err := inspect(ctx, root, false)
	if err != nil {
		return err
	}
	if !object.MatchString(commit) {
		return invalid
	}
	if _, err := os.Lstat(destination); !os.IsNotExist(err) || !rootPath(filepath.Dir(destination)) || filepath.Clean(destination) != destination {
		return invalid
	}
	if _, err := r.command(ctx, "-c", "checkout.workers=0", "worktree", "add", "--detach", "--", destination, commit); err != nil {
		return err
	}
	made, err := inspect(ctx, destination, true)
	if err != nil || made.Head != commit || made.Branch != "" || made.Dirty {
		return stale
	}
	made.fill(ctx)
	return nil
}

// Forward moves the branch of one of GateRook's own checkouts on to a later commit, so that its
// files are exactly those of this commit. Nobody else works there, so changes that somebody has
// left behind go. What Git ignores stays, such as installed packages. A checkout with commits of
// its own stays as it is.
func Forward(ctx context.Context, worktree, commit string) error {
	writers.Lock()
	defer writers.Unlock()
	r, err := inspect(ctx, worktree, false)
	if err != nil {
		return err
	}
	if !object.MatchString(commit) {
		return invalid
	}
	for _, step := range [][]string{{"merge-base", "--is-ancestor", r.Head, commit}, {"reset", "--quiet", "--hard", commit}, {"clean", "--quiet", "-ffd"}} {
		if _, err := r.command(ctx, step...); err != nil {
			return stale
		}
	}
	r.fill(ctx)
	return nil
}
