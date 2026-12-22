// Package git owns the narrow local repository boundary. It accepts native,
// previously granted roots and pinned commits, never command strings.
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
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type Repository struct {
	Root     string            `json:"-"`
	Branch   string            `json:"branch"`
	Head     string            `json:"head"`
	Branches []string          `json:"branches"`
	Heads    map[string]string `json:"heads"`
	Dirty    bool              `json:"dirty"`
	common   string
}

type Diff struct {
	Patch     string `json:"patch"`
	Digest    string `json:"digest"`
	Truncated bool   `json:"truncated"`
}

var (
	writers      sync.Mutex
	object       = regexp.MustCompile("^(?:[a-f0-9]{40}|[a-f0-9]{64})$")
	unsafeConfig = regexp.MustCompile(`^(?:include(?:if)?\.|filter\.|diff\..*\.(?:command|textconv)$|merge\..*\.driver$|extensions\.(?:worktreeconfig|partialclone)$|core\.(?:worktree|gitproxy|sshcommand|alternaterefscommand)$|remote\..*\.promisor$)`)
	invalid      = errors.New("Select an existing Git checkout with a local branch and safe Git settings.")
	// These reach the person as codes. The page explains each of them.
	stale    = errors.New("STALE")
	unsigned = errors.New("AUTHOR_REQUIRED")
	// Refusals of Merge. It has changed nothing when it returns one of them.
	conflict = errors.New("CONFLICT")
	behind   = errors.New("TARGET_BEHIND")
	dirty    = errors.New("TARGET_DIRTY")
	open     = errors.New("TARGET_OPEN")
)

type limitBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *limitBuffer) Write(p []byte) (int, error) {
	if len(p) > b.max-b.buf.Len() {
		return 0, errors.New("git output exceeds the review limit")
	}
	return b.buf.Write(p)
}

func command(ctx context.Context, dir string, args ...string) (string, error) {
	return indexed(ctx, dir, "", args...)
}
func indexed(ctx context.Context, dir, index string, args ...string) (string, error) {
	executable := "/usr/bin/git"
	if runtime.GOOS == "windows" {
		executable = `C:\Program Files\Git\cmd\git.exe`
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	flags := []string{"--no-pager", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull, "-c", "credential.helper=", "-c", "protocol.allow=never", "-c", "submodule.recurse=false", "-c", "commit.gpgSign=false", "-c", "core.untrackedCache=false", "-c", "log.showSignature=false", "-c", "diff.external="}
	cmd := exec.CommandContext(ctx, executable, append(flags, args...)...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_NO_LAZY_FETCH=1", "GIT_TERMINAL_PROMPT=0", "GIT_ATTR_NOSYSTEM=1"}
	if index != "" {
		cmd.Env = append(cmd.Env, "GIT_INDEX_FILE="+index)
	}
	out := &limitBuffer{max: 32 << 20}
	cmd.Stdout = out
	if err := cmd.Run(); err != nil {
		return "", errors.New("Local Git operation failed. Check the repository, branch and working tree.")
	}
	return out.buf.String(), nil
}

func rootPath(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\x00\r\n") {
		return false
	}
	actual, err := filepath.EvalSymlinks(path)
	return err == nil && actual == path
}

func Inspect(ctx context.Context, path string) (Repository, error) {
	return inspect(ctx, path, true)
}

// Index probes must never ask Git to inspect the contents of working files.
func inspect(ctx context.Context, path string, statusNeeded bool) (Repository, error) {
	var r Repository
	if !rootPath(path) {
		return r, invalid
	}
	marker, err := os.Lstat(filepath.Join(path, ".git"))
	if err != nil || (!marker.IsDir() && !marker.Mode().IsRegular()) {
		return r, invalid
	}
	get := func(args ...string) string {
		out, err := command(ctx, path, args...)
		if err != nil {
			return ""
		}
		return strings.TrimSuffix(out, "\n")
	}
	if get("rev-parse", "--show-toplevel") != path {
		return r, invalid
	}
	common := get("rev-parse", "--path-format=absolute", "--git-common-dir")
	if !rootPath(common) || filepath.Base(common) != ".git" {
		return r, invalid
	}
	gitDir := get("rev-parse", "--absolute-git-dir")
	if marker.IsDir() {
		if common != filepath.Join(path, ".git") || gitDir != common {
			return r, invalid
		}
	} else {
		if !rootPath(gitDir) || filepath.Dir(gitDir) != filepath.Join(common, "worktrees") {
			return r, invalid
		}
		b, err := os.ReadFile(filepath.Join(gitDir, "gitdir"))
		if err != nil || strings.TrimSuffix(string(b), "\n") != filepath.Join(path, ".git") {
			return r, invalid
		}
	}
	config, err := command(ctx, path, "config", "--local", "--no-includes", "--null", "--name-only", "--list")
	if err != nil {
		return r, invalid
	}
	for _, key := range strings.Split(config, "\x00") {
		if unsafeConfig.MatchString(strings.ToLower(key)) {
			return r, invalid
		}
	}
	branch := get("symbolic-ref", "--short", "HEAD")
	head := get("rev-parse", "--verify", "HEAD^{commit}")
	if branch == "" || !object.MatchString(head) || !utf8.ValidString(branch) {
		return r, invalid
	}
	status := ""
	if statusNeeded {
		status, err = command(ctx, path, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty")
		if err != nil {
			return r, invalid
		}
	}
	r = Repository{Root: path, Branch: branch, Head: head, Dirty: status != "", common: common, Heads: make(map[string]string)}
	refs := get("for-each-ref", "--format=%(objectname) %(refname:strip=2)", "refs/heads/")
	for line := range strings.SplitSeq(refs, "\n") {
		sha, name, ok := strings.Cut(line, " ")
		if !ok || !object.MatchString(sha) || !utf8.ValidString(name) {
			return Repository{}, invalid
		}
		r.Branches = append(r.Branches, name)
		r.Heads[name] = sha
	}
	if r.Heads[branch] != head {
		return Repository{}, stale
	}
	return r, nil
}

// Prepare creates a new branch and never reuses an existing directory or ref.
// A failed creation is left for human inspection rather than destructive cleanup.
func Prepare(ctx context.Context, root, base, expectedHead, branch, destination string) (Repository, error) {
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
	if _, err := command(ctx, root, "-c", "checkout.workers=0", "worktree", "add", "--no-track", "-b", branch, "--", destination, expectedHead); err != nil {
		return Repository{}, err
	}
	result, err := inspect(ctx, destination, false)
	if err != nil || result.Head != expectedHead || result.Branch != branch || result.common != r.common {
		return Repository{}, stale
	}
	return result, nil
}

// Discard takes back a worktree that Prepare has just made, with its branch.
// Nobody knows its folder yet. Changes in it come from Git, which can call files
// changed as soon as it has written them, as with other line endings than the
// repository asks for. A branch that has moved on stays.
func Discard(ctx context.Context, root, branch, head, worktree string) {
	writers.Lock()
	defer writers.Unlock()
	if _, err := command(ctx, root, "worktree", "remove", "--force", "--", worktree); err == nil {
		command(ctx, root, "update-ref", "-d", "refs/heads/"+branch, head)
	}
}

// Settle makes later commands in a new worktree faster. Git reads every file
// that is as new as its index, to the second, again in each of them.
func Settle(ctx context.Context, worktree string) {
	select {
	case <-ctx.Done():
		return
	case <-time.After(time.Until(time.Now().Truncate(time.Second).Add(time.Second))):
	}
	// A command that is stopped halfway would leave the index locked.
	command(context.WithoutCancel(ctx), worktree, "update-index", "-q", "--refresh")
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

// Fork returns the newest commit that two histories have in common.
func Fork(ctx context.Context, root, one, two string) (string, error) {
	if !object.MatchString(one) || !object.MatchString(two) {
		return "", invalid
	}
	commit, err := command(ctx, root, "merge-base", one, two)
	return strings.TrimSpace(commit), err
}

// Missing counts the commits up to tip that the history of another commit does
// not have.
func Missing(ctx context.Context, root, tip, other string) (int, error) {
	if !object.MatchString(tip) || !object.MatchString(other) {
		return 0, invalid
	}
	count, err := command(ctx, root, "rev-list", "--count", tip, "^"+other)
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
	patch, err := command(ctx, root, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--binary", "--ignore-submodules=dirty", baseSHA, "--")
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
	names, err := command(ctx, root, "ls-files", "--others", "--exclude-standard", "-z")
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
	if here && edited(ctx, targetRoot) {
		return "", dirty
	}
	if !here && checkedOut(ctx, target, branch) {
		return "", open
	}
	result := source.Head
	if !Holds(ctx, targetRoot, source.Head, previous) {
		if result, err = combine(ctx, targetRoot, previous, source, branch); err != nil {
			return "", err
		}
	}
	latest, err := Inspect(ctx, targetRoot)
	if err != nil || latest.Heads[branch] != previous || latest.Heads[source.Branch] != source.Head || latest.Branch != target.Branch {
		return "", stale
	}
	if here {
		_, err = command(ctx, targetRoot, "merge", "--ff-only", "--no-edit", "--no-autostash", "--no-overwrite-ignore", result)
	} else {
		_, err = command(ctx, targetRoot, "update-ref", "-m", "GateRook reviewed merge", "refs/heads/"+branch, result, previous)
	}
	final, e := Inspect(ctx, targetRoot)
	switch {
	case e != nil || final.Branch != target.Branch:
		return "", errors.New("OUTCOME_UNKNOWN")
	case err != nil && final.Heads[branch] == previous && here && !edited(ctx, targetRoot):
		// Git keeps a file that it does not track instead of replacing it.
		return "", dirty
	case err != nil && final.Heads[branch] == previous && !here:
		return "", stale
	case err != nil || final.Heads[branch] != result || here && edited(ctx, targetRoot):
		return "", errors.New("OUTCOME_UNKNOWN")
	}
	return result, nil
}

// edited tells whether a checkout has work that a merge must not touch. Files
// that Git does not track can stay: the merge stops instead of replacing them.
func edited(ctx context.Context, root string) bool {
	status, err := command(ctx, root, "status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty")
	dir, e := command(ctx, root, "rev-parse", "--absolute-git-dir")
	return err != nil || e != nil || status != "" || unfinished(strings.TrimSuffix(dir, "\n"))
}

// combine records the merge of a candidate into a branch that moved on.
func combine(ctx context.Context, root, previous string, source Repository, branch string) (string, error) {
	name, err := author(ctx, root, "user.name")
	if err != nil {
		return "", err
	}
	email, err := author(ctx, root, "user.email")
	if err != nil {
		return "", err
	}
	merge := func(theirs string) (string, error) {
		tree, err := command(ctx, root, "merge-tree", "--write-tree", "--no-messages", previous, theirs)
		return strings.TrimSpace(tree), err
	}
	tree, err := merge(source.Head)
	if err != nil {
		// Git before 2.38 cannot build a merge this way. It then fails for equal sides too.
		if _, err := merge(previous); err != nil {
			return "", errors.New("INCOMPATIBLE")
		}
		return "", conflict
	}
	title := fmt.Sprintf("Merge branch '%s' into %s", source.Branch, branch)
	commit, err := command(ctx, root, "-c", "user.name="+name, "-c", "user.email="+email, "commit-tree", tree, "-p", previous, "-p", source.Head, "-m", title)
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
