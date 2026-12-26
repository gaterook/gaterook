package git

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// filter stands in for Git LFS. It keeps content in the store of the repository
// and notes there when it would have to download something.
func filter(kind string) {
	git := func(args ...string) string {
		out, _ := exec.Command("git", args...).Output()
		return strings.TrimSpace(string(out))
	}
	store := filepath.Join(git("rev-parse", "--path-format=absolute", "--git-common-dir"), "lfs")
	object := func(oid string) string { return filepath.Join(store, "objects", oid[:2], oid[2:4], oid) }
	data, _ := io.ReadAll(os.Stdin)
	parts := pointer.FindStringSubmatch(string(data))
	switch {
	case kind == "wait":
		os.WriteFile(filepath.Join(store, "waits"), nil, 0600)
		time.Sleep(20 * time.Second)
	case kind == "clean" && parts == nil:
		sum := sha256.Sum256(data)
		path := object(hex.EncodeToString(sum[:]))
		os.MkdirAll(filepath.Dir(path), 0700)
		os.WriteFile(path, data, 0600)
		data = fmt.Appendf(nil, "version https://git-lfs.github.com/spec/v1\noid sha256:%s\nsize %d\n", filepath.Base(path), len(data))
	case kind == "smudge" && parts != nil && git("config", "--get", "lfs.fetchexclude") != "*":
		content, err := os.ReadFile(object(parts[1]))
		if err != nil || strconv.Itoa(len(content)) != parts[4] {
			os.WriteFile(filepath.Join(store, "downloads"), nil, 0600)
			os.Exit(1)
		}
		data = content
	}
	os.Stdout.Write(data)
}

// large makes a repository whose files are with Git LFS. It returns its folder,
// its commit and the store with their content.
func large(t *testing.T, files map[string]string) (root, head, store string) {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	person(t, fmt.Sprintf("[filter \"lfs\"]\n\tclean = '%[1]s' lfs clean\n\tsmudge = '%[1]s' lfs smudge\n\trequired\n", program))
	root, _, _ = sample(t)
	write(t, filepath.Join(root, ".gitattributes"), "*.bin filter=lfs -text\n")
	for name, text := range files {
		write(t, filepath.Join(root, name), text)
	}
	r, err := Inspect(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "-A"}, {"commit", "-m", "files"}} {
		if _, err := r.command(t.Context(), args...); err != nil {
			t.Fatal(args, err)
		}
	}
	if r, err = Inspect(t.Context(), root); err != nil || r.Dirty {
		t.Fatal(r, err)
	}
	return root, r.Head, filepath.Join(root, ".git", "lfs")
}

func text(t *testing.T, path ...string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(path...))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestContentOfGitLFSThatIsOnThisComputer(t *testing.T) {
	gittest.Full(t)
	files := map[string]string{"here.bin": "content", "-strange [name],*.bin": "strange", "gone.bin": "deleted", "short.bin": "damaged", "own.bin": "kept as a pointer", "a.txt": "text\n"}
	root, head, store := large(t, files)
	object := func(content string) string {
		sum := sha256.Sum256([]byte(content))
		oid := hex.EncodeToString(sum[:])
		return filepath.Join(store, "objects", oid[:2], oid[2:4], oid)
	}
	if err := os.Remove(object("deleted")); err != nil {
		t.Fatal(err)
	}
	write(t, object("damaged"), "dam")
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(t.Context(), root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	for name, want := range files {
		got := text(t, dest, name)
		if pointed := pointer.MatchString(got); pointed != (name == "gone.bin" || name == "short.bin") || !pointed && got != want {
			t.Fatalf("%s holds %q", name, got)
		}
	}
	if r, err := Inspect(t.Context(), dest); err != nil || r.Dirty {
		t.Fatal("the content counts as a change", r, err)
	}

	write(t, filepath.Join(dest, "here.bin"), "changed content")
	write(t, filepath.Join(dest, "new.bin"), "new content")
	d, err := Review(t.Context(), dest, head)
	if err != nil || !strings.Contains(d.Patch, "+oid sha256:"+filepath.Base(object("changed content"))) {
		t.Fatal(d.Patch, err)
	}
	if _, err := Commit(t.Context(), dest, head, d.Digest, "Change"); err != nil {
		t.Fatal(err)
	}
	// An agent looks at main and stays there. One file is a pointer that somebody keeps.
	r, err := Inspect(t.Context(), dest)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.command(t.Context(), "switch", "--detach", "main"); err != nil || os.Remove(filepath.Join(dest, "own.bin")) != nil {
		t.Fatal(err)
	}
	if _, err := r.command(t.Context(), "checkout-index", "-u", "own.bin"); err != nil || !pointer.MatchString(text(t, dest, "own.bin")) {
		t.Fatal(err)
	}
	if r, err = goBack(t.Context(), dest, "update/test"); err != nil || r.Branch != "update/test" || r.Dirty {
		t.Fatalf("%+v %v", r, err)
	}
	for name, want := range map[string]string{"here.bin": "changed content", "new.bin": "new content"} {
		if got := text(t, dest, name); got != want {
			t.Fatalf("back on the branch %s holds %q", name, got)
		}
	}
	if !pointer.MatchString(text(t, dest, "own.bin")) {
		t.Fatal("wrote a file that is the same on both sides")
	}
	if _, err := os.Stat(filepath.Join(store, "downloads")); err == nil {
		t.Fatal("Git LFS had to download")
	}
}

// A step that fails leaves the pointers that were there.
func TestGitLFSThatFails(t *testing.T) {
	gittest.Full(t)
	root, head, store := large(t, map[string]string{"one.bin": "one", "two.bin": "two"})
	dest := filepath.Join(filepath.Dir(root), "run")
	r, err := create(t.Context(), root, "main", head, "update/test", dest)
	if err != nil {
		t.Fatal(err)
	}
	if size, ok := r.stored("one.bin", store); !ok || size != 3 {
		t.Fatal(size, ok)
	}
	// The content is lost after the check.
	if err := os.RemoveAll(filepath.Join(store, "objects")); err != nil {
		t.Fatal(err)
	}
	r.rewrite(t.Context(), []string{"one.bin", "two.bin"})
	for _, name := range []string{"one.bin", "two.bin"} {
		if !pointer.MatchString(text(t, dest, name)) {
			t.Fatal(name, text(t, dest, name))
		}
	}
	if r, err = Inspect(t.Context(), dest); err != nil || r.Dirty {
		t.Fatal(r, err)
	}
}

func TestGitThatIsStoppedLeavesNoLock(t *testing.T) {
	gittest.Full(t)
	root, head, store := large(t, map[string]string{"one.bin": "one"})
	dest := filepath.Join(filepath.Dir(root), "run")
	if _, err := Prepare(t.Context(), root, "main", head, "update/test", dest); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dest, "one.bin"), "two")
	d, err := Review(t.Context(), dest, head)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Commit(t.Context(), dest, head, d.Digest, "Change"); err != nil {
		t.Fatal(err)
	}
	r, err := Inspect(t.Context(), dest)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.command(t.Context(), "switch", "--detach", "main"); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(os.Getenv("HOME"), ".gitconfig")
	write(t, config, strings.Replace(text(t, config), "lfs smudge", "lfs wait", 1))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(filepath.Join(store, "waits")); err == nil {
				cancel()
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	began := time.Now()
	if _, err := goBack(ctx, dest, "update/test"); err == nil || time.Since(began) > 10*time.Second {
		t.Fatal(err, time.Since(began))
	}
	if _, err := os.Stat(filepath.Join(store, "waits")); err != nil {
		t.Fatal("did not come to the file", err)
	}
	if locks, err := filepath.Glob(filepath.Join(root, ".git", "worktrees", "*", "*.lock")); err != nil || len(locks) != 0 {
		t.Fatal("the folder stays locked", locks, err)
	}
}
