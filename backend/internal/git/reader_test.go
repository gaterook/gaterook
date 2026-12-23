package git

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// The caller opens exactly what Reader names, so it must name no history but that
// of the folder.
func TestReaderNamesWhatACommandNeeds(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	ctx := t.Context()
	home := person(t, "[core]\n\texcludesFile = ~/ignored\n[filter \"shout\"]\n\tclean = tr a-z A-Z\n[credential]\n\thelper = store\n")
	write(t, filepath.Join(home, "ignored"), "*.log\n")
	inner, plain, linked := filepath.Join(root, "vendor", "lib"), filepath.Join(root, "plain"), filepath.Join(filepath.Dir(root), "linked")
	if err := errors.Join(os.MkdirAll(inner, 0700), os.Mkdir(plain, 0700), os.Mkdir(filepath.Join(root, "keys"), 0700)); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".env", "keys/app.pem", "pay.ts"} {
		write(t, filepath.Join(root, name), "text\n")
	}
	run("add", "-f", ".")
	run("commit", "-qm", "files")
	run("worktree", "add", "-q", linked)
	run("init", "-q", inner)
	write(t, filepath.Join(root, "new.pem"), "text\n")
	closed := []string{":(glob)**/.env*", ":(glob)**/*.pem"}
	history, ignored := filepath.Join(root, ".git"), filepath.Join(home, "ignored")
	for _, tc := range []struct {
		root, folder    string
		places, tracked []string
	}{
		{root, root, []string{history, ignored}, []string{filepath.Join(root, ".env"), filepath.Join(root, "keys", "app.pem")}},
		{root, filepath.Join(root, "keys"), []string{history, ignored}, []string{filepath.Join(root, ".env"), filepath.Join(root, "keys", "app.pem")}},
		{linked, linked, []string{history, ignored}, []string{filepath.Join(linked, ".env"), filepath.Join(linked, "keys", "app.pem")}},
		{root, inner, []string{history, filepath.Join(inner, ".git"), ignored}, nil},
		// The repository around a folder is none of its own.
		{plain, plain, []string{ignored}, nil},
	} {
		r, err := Reader(ctx, tc.root, tc.folder, closed, "log", "--format=%s")
		if err != nil || !slices.Equal(r.Places, tc.places) || !slices.Equal(r.Tracked, tc.tracked) || len(r.Programs) != 2 || r.Dir != tc.folder {
			t.Fatalf("%s: %+v %v", tc.folder, r, err)
		}
		settings := strings.Join(r.Env, "\n")
		if !strings.Contains(settings, "=core.excludesfile\n") || strings.Contains(settings, "filter.") || strings.Contains(settings, "credential") {
			t.Fatal(settings)
		}
		if out, err := r.Output(); (err == nil) != (tc.folder != plain && tc.folder != inner) || err == nil && string(out) != "files\nbase\n" {
			t.Fatal(tc.folder, string(out), err)
		}
	}
	// A folder can name the history of another checkout as its own.
	write(t, filepath.Join(plain, ".git"), "gitdir: "+history+"\n")
	if r, err := Reader(ctx, plain, plain, nil, "log"); err != nil || slices.Contains(r.Places, history) {
		t.Fatal(r.Places, err)
	}
}

// A repository says itself how Git shows its files. That holds only for what the
// caller has not decided.
func TestAttributesOfTheCallerAreTheStrongest(t *testing.T) {
	gittest.Full(t)
	root, _, run := sample(t)
	linked := filepath.Join(filepath.Dir(root), "linked")
	for name, text := range map[string]string{".env": "TOKEN=closed\n", "pay.ts": "open\n", "list.lock": "long\n", ".gitattributes": "* diff\n.env diff\n"} {
		write(t, filepath.Join(root, name), text)
	}
	run("add", "-f", ".")
	run("commit", "-qm", "files")
	run("worktree", "add", "-q", linked)
	own := filepath.Join(root, ".git", "info", "attributes")
	write(t, own, "*.lock -diff\n.env diff")
	for _, dir := range []string{root, linked} {
		for _, strong := range []bool{false, true} {
			r, err := Reader(t.Context(), dir, dir, nil, "show", "HEAD")
			empty := t.TempDir()
			if err == nil && strong {
				err = r.Enforce(t.Context(), empty, ".env* -diff\n")
			}
			if err != nil {
				t.Fatal(err)
			}
			out, err := r.Output()
			if text := string(out); err != nil || !strings.Contains(text, "+open") || strings.Contains(text, "+long") || strings.Contains(text, "+TOKEN") == strong {
				t.Fatal(dir, strong, text, err)
			}
			if err := os.RemoveAll(empty); err != nil {
				t.Fatal(err)
			}
		}
	}
	if text, err := os.ReadFile(own); err != nil || string(text) != "*.lock -diff\n.env diff" || run("status", "--short") != "" {
		t.Fatal("changed the repository", string(text), err)
	}
	// Outside of a repository there is nothing to hide.
	r, err := Reader(t.Context(), filepath.Dir(root), filepath.Dir(root), nil, "log")
	if err == nil {
		err = r.Enforce(t.Context(), t.TempDir(), ".env* -diff\n")
	}
	if err != nil || r.Run() == nil {
		t.Fatal(err)
	}
}

func TestAHashDoesNotSayWhatItStandsFor(t *testing.T) {
	gittest.Full(t)
	root, head, run := sample(t)
	if err := os.Mkdir(filepath.Join(root, "src"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"pay.ts", "src/new.ts"} {
		write(t, filepath.Join(root, name), "text\n")
	}
	run("add", ".")
	run("commit", "-qm", "files")
	run("tag", "-a", "v1", "-m", "first")
	blob, tree := run("rev-parse", "HEAD:pay.ts"), run("rev-parse", "HEAD^{tree}")
	run("tag", "file", blob)
	run("tag", "-a", "named", "-m", "a file", blob)
	run("tag", "-a", "folder", "-m", "a folder", tree)
	show := func(words []string) []string { return append([]string{"show"}, words...) }
	for _, words := range [][]string{{blob}, {blob[:10]}, {tree}, {"HEAD", blob}, {"HEAD.." + blob}, {blob + "..." + head}, {"^" + blob}, {"HEAD^{tree}"}, {"file"}, {"named"}, {"folder"}, {"v1^{tree}"}, {"-p", tree}, {"HEAD\n" + blob}} {
		if !Unnamed(t.Context(), root, show(words)...) {
			t.Error(words)
		}
	}
	// Git looks up no attributes in a folder of a commit.
	for word, want := range map[string]bool{"HEAD:": true, "HEAD:src": true, "v1:src/": true, "HEAD^{tree}:src": true, "HEAD:pay.ts": false, "HEAD:missing": false, ":/files": false, "a: b": false, "HEAD": false} {
		if got := Unnamed(t.Context(), root, "grep", "text", word); got != want {
			t.Errorf("%s: %t", word, got)
		}
	}
	for _, words := range [][]string{nil, {"HEAD"}, {head}, {head[:10]}, {"v1"}, {"HEAD~1..HEAD"}, {"main...HEAD"}, {"^main"}, {"HEAD:pay.ts"}, {"-S" + blob}, {"--", "pay.ts"}, {"missing"}, {""}} {
		if Unnamed(t.Context(), root, show(words)...) {
			t.Error(words)
		}
	}
	if Unnamed(t.Context(), filepath.Dir(root), "show", blob) {
		t.Error("found a hash without a repository")
	}
}
