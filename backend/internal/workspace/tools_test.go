package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// signInStand replaces the GitHub CLI with a script that waits for a file.
func signInStand(t *testing.T) (dir string) {
	t.Helper()
	dir = realTemp(t)
	script := "#!/bin/sh\ncd '" + dir + `'
if [ "$1" = --version ]; then echo 'gh version 2.95.0 (2026-06-17)'; exit; fi
echo $$ > process
echo '! First copy your one-time code: AB12-CD34' >&2
until [ -e approved ]; do /bin/sleep 0.05; done
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	places, own, wait := programs.Places, programs.Dir, patience
	programs.Places, programs.Dir, patience = func() []string { return []string{dir} }, "", 200*time.Millisecond
	t.Cleanup(func() { programs.Places, programs.Dir, patience = places, own, wait })
	return dir
}

func TestSignInToGitHubOutlivesARequest(t *testing.T) {
	dir := signInStand(t)
	s := runWorkspace(t)
	call := func(ctx context.Context, method string) (any, error) { return s.Handle(ctx, method, []byte("{}")) }
	if _, err := call(t.Context(), "private.github.finish"); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	begin := func() {
		t.Helper()
		request, end := context.WithCancel(t.Context())
		v, err := call(request, "private.github.begin")
		end()
		if err != nil || v.(map[string]string)["code"] != "AB12-CD34" {
			t.Fatal(v, err)
		}
	}
	begin()
	if v, err := call(t.Context(), "private.github.finish"); err != nil || v.(map[string]bool)["done"] {
		t.Fatal("GitHub still waits", v, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "approved"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	patience = 10 * time.Second
	if v, err := call(t.Context(), "private.github.finish"); err != nil || !v.(map[string]bool)["done"] {
		t.Fatal(v, err)
	}
	if _, err := call(t.Context(), "private.github.finish"); !errors.Is(err, stale) {
		t.Fatal("it ended twice", err)
	}
	if err := os.Remove(filepath.Join(dir, "approved")); err != nil {
		t.Fatal(err)
	}
	ended := func() {
		t.Helper()
		id, err := os.ReadFile(filepath.Join(dir, "process"))
		if err != nil {
			t.Fatal(err)
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(id)))
		if err != nil {
			t.Fatal(err)
		}
		if syscall.Kill(pid, 0) == nil {
			t.Fatal("the program goes on")
		}
		if _, err := call(t.Context(), "private.github.finish"); !errors.Is(err, stale) {
			t.Fatal("somebody can still finish it", err)
		}
	}
	begin()
	if _, err := call(t.Context(), "private.github.cancel"); err != nil {
		t.Fatal(err)
	}
	ended()
	begin()
	request, cancel := context.WithCancel(t.Context())
	time.AfterFunc(100*time.Millisecond, cancel)
	if _, err := call(request, "private.github.finish"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	ended()
}

func TestProgramsNeedTheDesktop(t *testing.T) {
	signInStand(t)
	s := runWorkspace(t)
	for method, inputs := range map[string][]string{
		"program.install":         {`{"id":"git"}`, `{}`},
		"github.signin":           {`{}`},
		"private.program.offer":   {`{}`, `{"id":"curl"}`, `{"id":"git","url":"https://example.org"}`},
		"private.program.install": {`{}`, `{"id":"../git"}`},
		"private.github.begin":    {`{"id":"git"}`, `{"host":"example.org"}`},
	} {
		for _, input := range inputs {
			if v, err := s.Handle(t.Context(), method, []byte(input)); err == nil {
				t.Fatal(method, input, v)
			}
		}
	}
	// This build knows no folder for its own copies.
	if _, err := s.Handle(t.Context(), "private.program.offer", []byte(`{"id":"git"}`)); err == nil || err.Error() != "INCOMPATIBLE" {
		t.Fatal(err)
	}
	// Nobody has to download what is there.
	if v, err := s.Handle(t.Context(), "private.program.offer", []byte(`{"id":"gh"}`)); err != nil || !v.(map[string]bool)["ready"] {
		t.Fatal(v, err)
	}
}

func TestADownloadOutlivesARequest(t *testing.T) {
	signInStand(t)
	s := runWorkspace(t)
	var started atomic.Int32
	arrived := make(chan error)
	fetch := func(ctx context.Context, name string) error {
		started.Add(1)
		select {
		case err := <-arrived:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	install := func(ctx context.Context) (bool, error) {
		v, err := s.tools.install(ctx, s.Ctx, "git", fetch)
		return v.(map[string]bool)["done"], err
	}
	request, cancel := context.WithCancel(t.Context())
	cancel()
	for _, ctx := range []context.Context{request, t.Context(), t.Context()} {
		if done, err := install(ctx); done || err != nil {
			t.Fatal(done, err)
		}
	}
	go func() { arrived <- nil }()
	patience = 10 * time.Second
	if done, err := install(t.Context()); !done || err != nil || started.Load() != 1 {
		t.Fatal(done, err, started.Load())
	}
	// The application closes during a download.
	patience = 10 * time.Millisecond
	if done, err := install(t.Context()); done || err != nil || started.Load() != 2 {
		t.Fatal(done, err, started.Load())
	}
	s.Wait()
	patience = 10 * time.Second
	if done, err := install(t.Context()); done || !errors.Is(err, context.Canceled) {
		t.Fatal(done, err)
	}
	// A failure is said once. The next request starts again.
	go func() { arrived <- errors.New("INTEGRITY") }()
	if done, err := install(t.Context()); done || err == nil || err.Error() != "INTEGRITY" {
		t.Fatal(done, err)
	}
	go func() { arrived <- nil }()
	if done, err := install(t.Context()); !done || err != nil || started.Load() != 4 {
		t.Fatal(done, err, started.Load())
	}
}
