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

// Discard takes such a checkout away again. Nobody else has worked in it.
func Discard(ctx context.Context, root, worktree string) error {
	if err := wipe(worktree); err != nil {
		return err
	}
	writers.Lock()
	defer writers.Unlock()
	_, err := command(ctx, root, "worktree", "prune")
	return err
}

// Forward moves the branch of a checkout on to a later commit. A checkout with work of its own
// stays as it is.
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
	if r.Head == commit {
		return nil
	}
	if _, err := r.command(ctx, "merge", "--quiet", "--ff-only", commit); err != nil {
		return stale
	}
	r.fill(ctx, r.Head, commit)
	return nil
}
