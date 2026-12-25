// Package git owns the narrow local repository boundary. It accepts native,
// previously granted roots and pinned commits, never command strings. Only
// Reader takes the words of an AI app, for its caller to confine.
package git

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

type Repository struct {
	Root     string            `json:"-"`
	Branch   string            `json:"branch"`
	Head     string            `json:"head"`
	Branches []string          `json:"branches"`
	Heads    map[string]string `json:"heads"`
	Dirty    bool              `json:"dirty"`
	common   string
	// What the person set for reading and storing files, for later calls.
	settings []string
}

type Diff struct {
	Patch     string `json:"patch"`
	Digest    string `json:"digest"`
	Truncated bool   `json:"truncated"`
}

var (
	writers sync.Mutex
	object  = regexp.MustCompile("^(?:[a-f0-9]{40}|[a-f0-9]{64})$")
	invalid = errors.New("Select an existing Git checkout with a local branch and safe Git settings.")
	// Why Git cannot be used in a folder that a person chose.
	risky = errors.New("The settings of this repository run other programs.")
	empty = errors.New("This repository has no commit on a local branch.")
	// These reach the person as codes. The page explains each of them.
	stale    = errors.New("STALE")
	unsigned = errors.New("AUTHOR_REQUIRED")
	staged   = errors.New("CHANGES_STAGED")
	// Refusals of Merge. It has changed nothing when it returns one of them.
	conflict = errors.New("CONFLICT")
	behind   = errors.New("TARGET_BEHIND")
	dirty    = errors.New("TARGET_DIRTY")
	open     = errors.New("TARGET_OPEN")
)

func rootPath(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\x00\r\n") {
		return false
	}
	actual, err := filepath.EvalSymlinks(path)
	return err == nil && actual == path
}

// same tells whether Git means this path. It can spell one in another way: with
// other slashes on Windows, with another case or composed letters on a Mac.
func same(said, path string) bool {
	one, err := os.Stat(filepath.FromSlash(said))
	two, e := os.Stat(path)
	return said != "" && err == nil && e == nil && os.SameFile(one, two)
}

// Inspect reads a checkout. A detached one has no branch.
func Inspect(ctx context.Context, path string) (Repository, error) {
	return inspect(ctx, path, true)
}

// locate finds where a checkout keeps its history. A folder that names the history
// of another checkout, which does not know this one, is refused.
func locate(ctx context.Context, path string) (string, error) {
	if !rootPath(path) {
		return "", invalid
	}
	marker, err := os.Lstat(filepath.Join(path, ".git"))
	if err != nil || (!marker.IsDir() && !marker.Mode().IsRegular()) {
		return "", invalid
	}
	if _, err := programs.First(ctx, "git"); err != nil {
		return "", err
	}
	if !same(answer(ctx, path, "rev-parse", "--show-toplevel"), path) {
		return "", invalid
	}
	common := filepath.FromSlash(answer(ctx, path, "rev-parse", "--path-format=absolute", "--git-common-dir"))
	gitDir := filepath.FromSlash(answer(ctx, path, "rev-parse", "--absolute-git-dir"))
	if !rootPath(common) || !rootPath(gitDir) {
		return "", invalid
	}
	if marker.IsDir() {
		if !same(common, filepath.Join(path, ".git")) || gitDir != common {
			return "", invalid
		}
		return common, nil
	}
	if filepath.Dir(gitDir) != filepath.Join(common, "worktrees") {
		return "", invalid
	}
	b, err := os.ReadFile(filepath.Join(gitDir, "gitdir"))
	back := filepath.FromSlash(strings.TrimSuffix(string(b), "\n"))
	if !filepath.IsAbs(back) {
		back = filepath.Join(gitDir, back)
	}
	if err != nil || !same(back, filepath.Join(path, ".git")) {
		return "", invalid
	}
	return common, nil
}

// answer is what Git says about its own records, and nothing after an error.
func answer(ctx context.Context, path string, args ...string) string {
	out, err := command(ctx, path, args...)
	if err != nil {
		return ""
	}
	return strings.TrimSuffix(out, "\n")
}

// Index probes must never ask Git to inspect the contents of working files. A
// repository that cannot be used still says which one it is.
func inspect(ctx context.Context, path string, statusNeeded bool) (Repository, error) {
	r := Repository{Root: path}
	var err error
	if r.common, err = locate(ctx, path); err != nil {
		return r, err
	}
	get := func(args ...string) string { return answer(ctx, path, args...) }
	if r.settings, err = configured(ctx, path); err != nil {
		return r, err
	}
	branch := get("symbolic-ref", "--short", "HEAD")
	head := get("rev-parse", "--verify", "HEAD^{commit}")
	if !object.MatchString(head) {
		return r, empty
	}
	if !utf8.ValidString(branch) {
		return r, invalid
	}
	status := ""
	if statusNeeded {
		status, err = r.command(ctx, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty")
		if err != nil {
			return r, invalid
		}
	}
	heads := make(map[string]string)
	branches := []string{}
	for line := range strings.SplitSeq(get("for-each-ref", "--format=%(objectname) %(refname:strip=2)", "refs/heads/"), "\n") {
		if line == "" {
			continue
		}
		sha, name, ok := strings.Cut(line, " ")
		if !ok || !object.MatchString(sha) || !utf8.ValidString(name) {
			return r, invalid
		}
		branches = append(branches, name)
		heads[name] = sha
	}
	if len(heads) == 0 {
		return r, empty
	}
	if branch != "" && heads[branch] != head {
		return r, stale
	}
	r.Branch, r.Head, r.Branches, r.Heads, r.Dirty = branch, head, branches, heads, status != ""
	return r, nil
}

// Prepare creates a new branch and never reuses an existing directory or ref.
// A failed creation is left for human inspection rather than destructive cleanup.
func Prepare(ctx context.Context, root, base, expectedHead, branch, destination string) (Repository, error) {
	r, err := create(ctx, root, base, expectedHead, branch, destination)
	if err == nil {
		// Nobody else knows this folder yet, so no other work has to wait.
		r.fill(ctx)
	}
	return r, err
}

func create(ctx context.Context, root, base, expectedHead, branch, destination string) (Repository, error) {
	writers.Lock()
	defer writers.Unlock()
	r, err := inspect(ctx, root, false)
	if err != nil {
		return Repository{}, err
	}
	if !object.MatchString(expectedHead) || r.Heads[base] != expectedHead {
		return Repository{}, stale
	}
	if _, err := os.Lstat(destination); !os.IsNotExist(err) || !rootPath(filepath.Dir(destination)) || filepath.Clean(destination) != destination {
		return Repository{}, invalid
	}
	if branch == "" || strings.HasPrefix(branch, "-") || strings.Contains(branch, "@{") || r.Heads[branch] != "" {
		return Repository{}, invalid
	}
	if _, err := command(ctx, root, "check-ref-format", "--branch", branch); err != nil {
		return Repository{}, invalid
	}
	// One worker for each processor writes the files of a large repository.
	if _, err := r.command(ctx, "-c", "checkout.workers=0", "worktree", "add", "--no-track", "-b", branch, "--", destination, expectedHead); err != nil {
		return Repository{}, err
	}
	result, err := inspect(ctx, destination, false)
	if err != nil || result.Head != expectedHead || result.Branch != branch || result.common != r.common {
		return Repository{}, stale
	}
	return result, nil
}

// Unsaved tells what would be lost with a checkout: the number of files with
// changes that are not committed, and whether there can be more. That is so with
// commits on no branch, and with submodules, whose history lies in the worktree.
func (r Repository) Unsaved(ctx context.Context) (files int, more bool, err error) {
	list, err := r.command(ctx, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=dirty")
	if err != nil {
		return 0, false, err
	}
	_, e := os.Lstat(filepath.Join(filepath.FromSlash(answer(ctx, r.Root, "rev-parse", "--absolute-git-dir")), "modules"))
	loose := r.Branch == "" && answer(ctx, r.Root, "for-each-ref", "--count=1", "--contains", r.Head) == ""
	return strings.Count(list, "\x00"), loose || !os.IsNotExist(e), nil
}

// Remove takes a worktree off the disk with everything in it, also with changes
// that only Git sees, such as other line endings. Its branch was made at head and
// goes along as long as it still is there. A branch that has moved on stays.
func Remove(ctx context.Context, root, branch, head, worktree string) error {
	// The folder that the worktree was made from can be gone while its history is
	// still there, so the worktree itself knows best where that is.
	common, err := locate(ctx, worktree)
	if err != nil {
		common, err = locate(ctx, root)
	}
	if e := wipe(worktree); e != nil || err != nil {
		return e
	}
	writers.Lock()
	defer writers.Unlock()
	// The second force is for a worktree that somebody has locked.
	command(ctx, common, "worktree", "remove", "--force", "--force", "--", worktree)
	if answer(ctx, common, "rev-parse", "--verify", "refs/heads/"+branch) == head && !checkedOut(ctx, Repository{Root: common, common: common}, branch) {
		command(ctx, common, "update-ref", "-d", "refs/heads/"+branch, head)
	}
	return nil
}

// wipe also removes what a build has left in folders that it made read-only.
func wipe(dir string) error {
	if os.RemoveAll(dir) == nil {
		return nil
	}
	filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err == nil && entry.IsDir() {
			os.Chmod(path, 0700)
		}
		return nil
	})
	return os.RemoveAll(dir)
}

// Settle makes later commands in a new worktree faster. Git reads every file
// that is as new as its index, to the second, again in each of them.
func Settle(ctx context.Context, worktree string) {
	select {
	case <-ctx.Done():
		return
	case <-time.After(time.Until(time.Now().Truncate(time.Second).Add(time.Second))):
	}
	settings, err := configured(ctx, worktree)
	if err != nil {
		return
	}
	// A command that is stopped halfway would leave the index locked.
	Repository{Root: worktree, settings: settings}.command(context.WithoutCancel(ctx), "update-index", "-q", "--refresh")
}

// added writes a file Git does not track yet as its own patch. Every content line
// carries a marker, so text inside the file cannot pass for another file's header.
func added(name string, mode os.FileMode, data []byte, binary bool) string {
	from, to := pathname("a/"+name), pathname("b/"+name)
	bits := "100644"
	if mode&0o111 != 0 {
		bits = "100755"
	}
	var out strings.Builder
	fmt.Fprintf(&out, "diff --git %s %s\nnew file mode %s\n", from, to, bits)
	if binary {
		fmt.Fprintf(&out, "Binary files /dev/null and %s differ\n", to)
		return out.String()
	}
	if len(data) == 0 {
		return out.String()
	}
	text, ended := strings.CutSuffix(string(data), "\n")
	lines := strings.Split(text, "\n")
	if strings.Contains(name, " ") {
		to += "\t"
	}
	count := ""
	if len(lines) > 1 {
		count = fmt.Sprintf(",%d", len(lines))
	}
	fmt.Fprintf(&out, "--- /dev/null\n+++ %s\n@@ -0,0 +1%s @@\n", to, count)
	for _, line := range lines {
		out.WriteString("+" + line + "\n")
	}
	if !ended {
		out.WriteString("\\ No newline at end of file\n")
	}
	return out.String()
}

// pathname quotes a path exactly as Git does in a patch header.
func pathname(name string) string {
	if !strings.ContainsFunc(name, func(r rune) bool { return r < ' ' || r > '~' || r == '"' || r == '\\' }) {
		return name
	}
	var out strings.Builder
	out.WriteByte('"')
	for _, b := range []byte(name) {
		switch {
		case b == '"' || b == '\\':
			out.WriteByte('\\')
			out.WriteByte(b)
		case b < ' ' || b > '~':
			fmt.Fprintf(&out, "\\%03o", b)
		default:
			out.WriteByte(b)
		}
	}
	out.WriteByte('"')
	return out.String()
}

// Review fingerprints the complete tracked patch, index, and new file bytes
// before imposing the text preview limit. Reject unsupported special files.
func Review(ctx context.Context, root, baseSHA string) (Diff, error) {
	r, err := Inspect(ctx, root)
	if err != nil {
		return Diff{}, err
	}
	return r.Changes(ctx, baseSHA)
}

// Holds tells whether a commit is a part of the history that ends with tip.
func Holds(ctx context.Context, root, tip, commit string) bool {
	if !object.MatchString(tip) || !object.MatchString(commit) {
		return false
	}
	_, err := command(ctx, root, "merge-base", "--is-ancestor", commit, tip)
	return err == nil
}

// Lacks tells whether the newest work of a checkout does not continue a commit.
// The repository may never have seen that commit. A folder that cannot be read
// tells nothing, so it lacks nothing.
func Lacks(ctx context.Context, root, commit string) bool {
	head, err := command(ctx, root, "rev-parse", "--verify", "HEAD^{commit}")
	return err == nil && !Holds(ctx, root, strings.TrimSpace(head), commit)
}

// Fork returns the newest commit that two histories have in common.
func Fork(ctx context.Context, root, one, two string) (string, error) {
	if !object.MatchString(one) || !object.MatchString(two) {
		return "", invalid
	}
	commit, err := command(ctx, root, "merge-base", one, two)
	return strings.TrimSpace(commit), err
}

// Missing counts the commits up to tip that the history of another commit does
// not have. The first of the others that this repository has counts. Without one
// all commits are missing.
func Missing(ctx context.Context, root, tip string, others ...string) (int, error) {
	if !object.MatchString(tip) {
		return 0, invalid
	}
	args := []string{"rev-list", "--count", tip}
	for _, other := range others {
		// A commit that is here belongs to its own history.
		if Holds(ctx, root, other, other) {
			args = append(args, "^"+other)
			break
		}
	}
	count, err := command(ctx, root, args...)
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(count))
}

// Changes is the review of a repository whose state is known already.
func (r Repository) Changes(ctx context.Context, baseSHA string) (Diff, error) {
	root := r.Root
	if !object.MatchString(baseSHA) {
		return Diff{}, invalid
	}
	if !Holds(ctx, root, r.Head, baseSHA) {
		return Diff{}, stale
	}
	h := sha256.New()
	record := func(data string) { fmt.Fprintf(h, "%d:", len(data)); io.WriteString(h, data) }
	for _, v := range []string{root, r.common, r.Branch, r.Head, baseSHA} {
		record(v)
	}
	index, err := command(ctx, root, "ls-files", "--stage", "-z")
	if err != nil {
		return Diff{}, err
	}
	record(index)
	patch, err := r.command(ctx, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--binary", "--ignore-submodules=dirty", baseSHA, "--")
	if err != nil {
		return Diff{}, err
	}
	record(patch)
	// The envelope also carries metadata, escaping and the authenticated frame.
	const maximum = 320000
	incomplete := !utf8.ValidString(patch) || strings.Contains(patch, "\nGIT binary patch\n")
	var preview strings.Builder
	appendText := func(s string) {
		if left := maximum + 1 - preview.Len(); left > 0 {
			preview.WriteString(s[:min(left, len(s))])
		}
	}
	appendText(patch)
	names, err := r.command(ctx, "ls-files", "--others", "--exclude-standard", "-z")
	if err != nil {
		return Diff{}, err
	}
	tree, err := os.OpenRoot(root)
	if err != nil {
		return Diff{}, invalid
	}
	defer tree.Close()
	remaining := int64(32 << 20)
	for name := range strings.SplitSeq(names, "\x00") {
		if name == "" {
			continue
		}
		info, err := tree.Lstat(name)
		if err != nil || !info.Mode().IsRegular() || info.Size() > remaining || !utf8.ValidString(name) {
			return Diff{}, invalid
		}
		f, err := tree.Open(name)
		if err != nil {
			return Diff{}, invalid
		}
		actual, err := f.Stat()
		if err != nil || !os.SameFile(info, actual) {
			f.Close()
			return Diff{}, stale
		}
		data, err := io.ReadAll(io.LimitReader(f, remaining+1))
		f.Close()
		if err != nil || int64(len(data)) != info.Size() {
			return Diff{}, stale
		}
		remaining -= int64(len(data))
		record(name)
		record(info.Mode().String())
		record(string(data))
		binary := bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data)
		incomplete = incomplete || binary
		appendText(added(name, info.Mode(), data, binary))
	}
	s := preview.String()
	return Diff{Patch: strings.ToValidUTF8(s[:min(len(s), maximum)], "?"), Digest: hex.EncodeToString(h.Sum(nil)), Truncated: incomplete || len(s) > maximum}, nil
}

// Merge brings a reviewed, committed candidate into a local branch of the same
// repository. Only the reviewed commits can land: the branch must already hold
// the revision that the run started from. A branch with newer work gets a merge
// commit, and one that has none simply moves to the candidate. The commit is
// built from objects alone, so a conflict leaves every file and ref as it was.
func Merge(ctx context.Context, targetRoot, sourceRoot, baseSHA, expectedDigest, branch string) (string, error) {
	writers.Lock()
	defer writers.Unlock()
	target, err := Inspect(ctx, targetRoot)
	if err != nil {
		return "", err
	}
	source, err := Inspect(ctx, sourceRoot)
	if err != nil {
		return "", err
	}
	previous := target.Heads[branch]
	if targetRoot == sourceRoot || source.common != target.common || source.Dirty || previous == "" || branch == source.Branch || source.Head == baseSHA {
		return "", stale
	}
	diff, err := Review(ctx, sourceRoot, baseSHA)
	if err != nil || diff.Truncated || diff.Digest != expectedDigest {
		return "", stale
	}
	if !Holds(ctx, targetRoot, previous, baseSHA) {
		return "", behind
	}
	if Holds(ctx, targetRoot, previous, source.Head) {
		return previous, nil
	}
	// A checkout of the branch has to move with it. Only the registered one may.
	here := target.Branch == branch
	if here && target.edited(ctx) {
		return "", dirty
	}
	if !here && checkedOut(ctx, target, branch) {
		return "", open
	}
	result := source.Head
	if !Holds(ctx, targetRoot, source.Head, previous) {
		if result, err = target.combine(ctx, previous, source, branch); err != nil {
			return "", err
		}
	}
	latest, err := Inspect(ctx, targetRoot)
	if err != nil || latest.Heads[branch] != previous || latest.Heads[source.Branch] != source.Head || latest.Branch != target.Branch {
		return "", stale
	}
	if here {
		if _, err = target.command(ctx, "merge", "--ff-only", "--no-edit", "--no-autostash", "--no-overwrite-ignore", result); err == nil {
			target.fill(ctx, previous, result)
		}
	} else {
		_, err = command(ctx, targetRoot, "update-ref", "-m", "GateRook reviewed merge", "refs/heads/"+branch, result, previous)
	}
	final, e := Inspect(ctx, targetRoot)
	switch {
	case e != nil || final.Branch != target.Branch:
		return "", errors.New("OUTCOME_UNKNOWN")
	case err != nil && final.Heads[branch] == previous && here && !target.edited(ctx):
		// Git keeps a file that it does not track instead of replacing it.
		return "", dirty
	case err != nil && final.Heads[branch] == previous && !here:
		return "", stale
	case err != nil || final.Heads[branch] != result || here && target.edited(ctx):
		return "", errors.New("OUTCOME_UNKNOWN")
	}
	return result, nil
}

// edited tells whether a checkout has work that a merge must not touch. Files
// that Git does not track can stay: the merge stops instead of replacing them.
func (r Repository) edited(ctx context.Context) bool {
	status, err := r.command(ctx, "status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty")
	dir, e := command(ctx, r.Root, "rev-parse", "--absolute-git-dir")
	return err != nil || e != nil || status != "" || unfinished(strings.TrimSuffix(dir, "\n"))
}

// combine records the merge of a candidate into a branch that moved on.
func (r Repository) combine(ctx context.Context, previous string, source Repository, branch string) (string, error) {
	name, err := r.author(ctx, "user.name")
	if err != nil {
		return "", err
	}
	email, err := r.author(ctx, "user.email")
	if err != nil {
		return "", err
	}
	tree, err := r.command(ctx, "merge-tree", "--write-tree", "--no-messages", previous, source.Head)
	tree = strings.TrimSpace(tree)
	if err != nil {
		return "", conflict
	}
	title := fmt.Sprintf("Merge branch '%s' into %s", source.Branch, branch)
	commit, err := command(ctx, r.Root, "-c", "user.name="+name, "-c", "user.email="+email, "commit-tree", tree, "-p", previous, "-p", source.Head, "-m", title)
	commit = strings.TrimSpace(commit)
	if err != nil || !object.MatchString(tree) || !object.MatchString(commit) {
		return "", stale
	}
	return commit, nil
}

// checkedOut also reports a branch as open when the list cannot be read, and an
// alias of another branch, which would move that one instead.
func checkedOut(ctx context.Context, r Repository, branch string) bool {
	if _, err := command(ctx, r.Root, "symbolic-ref", "--quiet", "refs/heads/"+branch); err == nil {
		return true
	}
	list, err := command(ctx, r.Root, "worktree", "list", "--porcelain", "-z")
	return err != nil || strings.Contains("\x00"+list, "\x00branch refs/heads/"+branch+"\x00") || returning(r.common, branch)
}

// returning tells whether a folder rebases or bisects a branch. Git lists it as
// detached, although it returns to the branch and expects the old commit there.
func returning(common, branch string) bool {
	dirs := []string{common}
	linked, err := os.ReadDir(filepath.Join(common, "worktrees"))
	for _, entry := range linked {
		dirs = append(dirs, filepath.Join(common, "worktrees", entry.Name()))
	}
	for _, dir := range dirs {
		for _, name := range []string{"rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"} {
			data, _ := os.ReadFile(filepath.Join(dir, name))
			if strings.TrimPrefix(strings.TrimSpace(string(data)), "refs/heads/") == branch {
				return true
			}
		}
	}
	return err != nil && !os.IsNotExist(err)
}

// Identity binds a registered repository to its actual common directory.
// Worktrees of the same repository share this identity.
func (r Repository) Identity() string {
	st, err := os.Stat(r.common)
	if err != nil || !st.IsDir() {
		return ""
	}
	value := sha256.Sum256([]byte(r.common + "\x00" + diskIdentity(st)))
	return hex.EncodeToString(value[:])
}
