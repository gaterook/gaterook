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

func TestAHashDoesNotSayWhatItStandsFor(t *testing.T) {
	gittest.Full(t)
	root, head, run := sample(t)
	write(t, filepath.Join(root, "pay.ts"), "text\n")
	run("add", ".")
	run("commit", "-qm", "files")
	run("tag", "-a", "v1", "-m", "first")
	blob, tree := run("rev-parse", "HEAD:pay.ts"), run("rev-parse", "HEAD^{tree}")
	run("tag", "file", blob)
	for _, words := range [][]string{{blob}, {blob[:10]}, {tree}, {"HEAD", blob}, {"HEAD.." + blob}, {blob + "..." + head}, {"^" + blob}, {"HEAD^{tree}"}, {"file"}, {"v1^{tree}"}, {"-p", tree}, {"HEAD\n" + blob}} {
		if !Unnamed(t.Context(), root, words) {
			t.Error(words)
		}
	}
	for _, words := range [][]string{nil, {"HEAD"}, {head}, {head[:10]}, {"v1"}, {"HEAD~1..HEAD"}, {"main...HEAD"}, {"^main"}, {"HEAD:pay.ts"}, {"-S" + blob}, {"--", "pay.ts"}, {"missing"}, {""}} {
		if Unnamed(t.Context(), root, words) {
			t.Error(words)
		}
	}
	if Unnamed(t.Context(), filepath.Dir(root), []string{blob}) {
		t.Error("found a hash without a repository")
	}
}
