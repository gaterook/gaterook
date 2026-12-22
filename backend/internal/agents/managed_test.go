package agents

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sync/atomic"
	"testing"
)

// cloned copies a program or a folder. On APFS that takes no time.
func cloned(t *testing.T, from, to string) {
	t.Helper()
	if out, err := exec.CommandContext(t.Context(), "/bin/cp", "-c", "-R", from, to).CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
}

// flipped changes one bit in the middle of a file and puts the time back.
func flipped(t *testing.T, path string) {
	t.Helper()
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	b, at := make([]byte, 1), before.Size()/2
	_, read := f.ReadAt(b, at)
	b[0] ^= 1
	_, write := f.WriteAt(b, at)
	if read != nil || write != nil || f.Close() != nil || os.Chtimes(path, before.ModTime(), before.ModTime()) != nil {
		t.Fatal("cannot change the copy")
	}
	if after, err := os.Stat(path); err != nil || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("the change shows in the size or the time", err)
	}
}

func TestCheckHoldsUntilTheFileChanges(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("only macOS tells the state of a file")
	}
	path := filepath.Join(temp(t), "program")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(path, []byte("good"), 0700))
	born, err := os.Stat(path)
	must(err)
	runs := 0
	ask := func() bool {
		return unchanged(t.Context(), path, func() string { return fileStates(path) }, func() bool {
			runs++
			text, _ := os.ReadFile(path)
			return string(text) == "good"
		})
	}
	for _, step := range []struct {
		name   string
		change func()
		ok     bool
		runs   int
	}{
		{"first", func() {}, true, 1},
		{"no change", func() {}, true, 0},
		{"other bytes with the old size and time", func() { flipped(t, path) }, false, 2},
		{"the right bytes again", func() { flipped(t, path) }, true, 1},
		{"another file in its place", func() {
			must(os.WriteFile(path+".new", []byte("good"), 0700))
			must(os.Chtimes(path+".new", born.ModTime(), born.ModTime()))
			must(os.Rename(path+".new", path))
		}, true, 1},
		{"other permissions", func() { must(os.Chmod(path, 0755)) }, true, 1},
		{"a link in its place", func() {
			must(os.Rename(path, path+".real"))
			must(os.Symlink(path+".real", path))
		}, true, 2},
		{"gone", func() { must(os.Remove(path)) }, false, 2},
	} {
		step.change()
		runs = 0
		if first, second := ask(), ask(); first != step.ok || second != step.ok || runs != step.runs {
			t.Errorf("%s: %v and %v after %d checks", step.name, first, second, runs)
		}
	}
}

func TestCheckDoesNotHoldForFilesThatChangedMeanwhile(t *testing.T) {
	name, state, runs := temp(t), "one", 0
	ask := func() bool {
		return unchanged(t.Context(), name, func() string { return state }, func() bool {
			runs++
			state = "two"
			return true
		})
	}
	for _, want := range []int{1, 2, 2} {
		if !ask() || runs != want {
			t.Fatal("expected", want, "checks, not", runs)
		}
	}
}

func TestChecksAtTheSameTimeShareOne(t *testing.T) {
	name, runs := temp(t), atomic.Int32{}
	began, release := make(chan struct{}), make(chan struct{})
	ask := func(ctx context.Context) <-chan bool {
		got := make(chan bool, 1)
		go func() {
			got <- unchanged(ctx, name, func() string { return "same" }, func() bool {
				if runs.Add(1) == 1 {
					close(began)
				}
				<-release
				return true
			})
		}()
		return got
	}
	answers := []<-chan bool{ask(t.Context())}
	<-began
	for range 3 {
		answers = append(answers, ask(t.Context()))
	}
	ctx, stop := context.WithCancel(t.Context())
	stopped := ask(ctx)
	stop()
	if <-stopped {
		t.Error("a stopped turn waits for an answer")
	}
	close(release)
	for _, got := range answers {
		if !<-got {
			t.Error("a passed check was lost")
		}
	}
	if runs.Load() != 1 || <-ask(ctx) {
		t.Error("expected one check and no answer after the end:", runs.Load())
	}
}

func TestDesktopOpensOnlyTheNamedApp(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS apps")
	}
	root, app := temp(t), providers["cursor"].apps[0]
	place := func(name, plist string) string {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Join(path, "Contents"), 0700); err != nil {
			t.Fatal(err)
		}
		if plist != "" {
			if err := os.WriteFile(filepath.Join(path, "Contents", "Info.plist"), []byte(plist), 0600); err != nil {
				t.Fatal(err)
			}
		}
		return path
	}
	named := func(id string) string {
		return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>` + app.identifier + `</string><key>CFBundleIdentifier</key><string>` + id + `</string></dict></plist>`
	}
	path := place("Cursor.app", named(app.identifier))
	cmd, err := desktopCommand(t.Context(), path, app.identifier)
	if err != nil || !slices.Equal(cmd.Args, []string{"/usr/bin/open", "-g", "-a", path}) || !slices.Equal(cmd.Env, []string{"PATH=/usr/bin:/bin"}) {
		t.Fatal("the app cannot be opened", err)
	}
	link := filepath.Join(root, "Link.app")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	for name, other := range map[string]string{
		"another app":        place("Other.app", named(app.identifier+".other")),
		"no description":     place("Empty.app", ""),
		"broken description": place("Broken.app", "Cursor"),
		"not an app":         place("Cursor", named(app.identifier)),
		"a link":             link,
		"missing":            filepath.Join(root, "Missing.app"),
		"a relative path":    "Cursor.app",
	} {
		if cmd, err := desktopCommand(t.Context(), other, app.identifier); err == nil || cmd != nil {
			t.Error("opens", name)
		}
	}
	if err := LaunchDesktop(t.Context(), "../app"); !errors.Is(err, unavailable) {
		t.Error("opens an unknown provider")
	}
}
