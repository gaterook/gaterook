package git

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

func author(ctx context.Context, root, key string) (string, error) {
	v, err := command(ctx, root, "config", "--local", "--no-includes", "--get", key)
	if err != nil {
		home, e := os.UserHomeDir()
		if e != nil {
			return "", invalid
		}
		// Only the two author fields are read. Do not load includes, hooks,
		// aliases, credentials or any other global settings into the child.
		v, err = command(ctx, root, "config", "--file", filepath.Join(home, ".gitconfig"), "--no-includes", "--get", key)
	}
	v = strings.TrimSpace(v)
	if err != nil || v == "" || len(v) > 256 || strings.IndexFunc(v, unicode.IsControl) >= 0 || strings.ContainsAny(v, "<>") {
		return "", unsigned
	}
	return v, nil
}

// unfinished tells whether a merge, rebase or similar still waits for its end.
func unfinished(dir string) bool {
	for _, name := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			return true
		}
	}
	return false
}

// Commit is a separate human action on an isolated task branch. A private
// index keeps unreviewed concurrent edits and pre-existing staged work out.
// Compare two independently prepared trees around a fresh review, and move
// the selected ref only if the reviewed source revision is still current.
func Commit(ctx context.Context, sourceRoot, baseSHA, expectedDigest, title string) (string, error) {
	writers.Lock()
	defer writers.Unlock()
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) || utf8.RuneCountInString(title) > 256 || strings.IndexFunc(title, unicode.IsControl) >= 0 {
		return "", invalid
	}
	r, err := Inspect(ctx, sourceRoot)
	if err != nil || !strings.HasPrefix(r.Branch, "update/") || !r.Dirty {
		return "", stale
	}
	location, err := command(ctx, sourceRoot, "rev-parse", "--absolute-git-dir")
	dir := strings.TrimSuffix(location, "\n")
	if err != nil || filepath.Dir(dir) != filepath.Join(r.common, "worktrees") || !rootPath(dir) {
		return "", invalid
	}
	if unfinished(dir) {
		return "", stale
	}
	lock := filepath.Join(dir, "index.lock")
	handle, err := os.OpenFile(lock, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", stale
	}
	defer handle.Close()
	installed := false
	defer func() {
		if !installed {
			os.Remove(lock)
		}
	}()
	if _, err := command(ctx, sourceRoot, "diff", "--quiet", "--no-ext-diff", "--cached", r.Head, "--"); err != nil {
		return "", errors.New("This checkout has staged changes. Preserve or commit them separately.")
	}
	review := func() bool {
		d, err := Review(ctx, sourceRoot, baseSHA)
		return err == nil && !d.Truncated && d.Digest == expectedDigest && d.Patch != ""
	}
	if !review() {
		return "", stale
	}
	name, err := author(ctx, sourceRoot, "user.name")
	if err != nil {
		return "", err
	}
	email, err := author(ctx, sourceRoot, "user.email")
	if err != nil {
		return "", err
	}
	scratch, err := os.MkdirTemp(dir, "review-")
	if err != nil {
		return "", invalid
	}
	defer os.RemoveAll(scratch)
	prepare := func(index string) string {
		if _, err := indexed(ctx, sourceRoot, index, "read-tree", r.Head); err != nil {
			return ""
		}
		if _, err := indexed(ctx, sourceRoot, index, "add", "--all", "--", "."); err != nil {
			return ""
		}
		tree, err := indexed(ctx, sourceRoot, index, "write-tree")
		if err != nil {
			return ""
		}
		return strings.TrimSpace(tree)
	}
	index := filepath.Join(scratch, "index")
	tree := prepare(index)
	if !object.MatchString(tree) || !review() || tree != prepare(filepath.Join(scratch, "verify")) {
		return "", stale
	}
	f, err := os.Open(index)
	if err != nil {
		return "", invalid
	}
	_, err = io.Copy(handle, f)
	f.Close()
	if err != nil || handle.Sync() != nil || handle.Close() != nil {
		return "", invalid
	}
	result, err := command(ctx, sourceRoot, "-c", "user.name="+name, "-c", "user.email="+email, "commit-tree", tree, "-p", r.Head, "-m", title)
	candidate := strings.TrimSpace(result)
	if err != nil || !object.MatchString(candidate) || !review() {
		return "", stale
	}
	if _, err := command(ctx, sourceRoot, "update-ref", "-m", "GateRook reviewed commit", "refs/heads/"+r.Branch, candidate, r.Head); err != nil {
		return "", stale
	}
	if err := os.Rename(lock, filepath.Join(dir, "index")); err != nil {
		return "", errors.New("The commit was created but its index needs manual reconciliation.")
	}
	installed = true
	return candidate, nil
}
