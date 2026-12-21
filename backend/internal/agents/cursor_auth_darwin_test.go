package agents

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func cursorAuthFixture(t *testing.T) (string, string) {
	t.Helper()
	home, dir := temp(t), temp(t)
	t.Setenv("HOME", home)
	file := filepath.Join(home, "Library", "Keychains", "login.keychain-db")
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("synthetic"), 0644); err != nil {
		t.Fatal(err)
	}
	return dir, file
}

func TestCursorAuthPolicyRejectsUnsafePaths(t *testing.T) {
	for _, scenario := range []string{"missing", "mode", "hardlink", "symlink", "parent", "profile", "overlap"} {
		t.Run(scenario, func(t *testing.T) {
			dir, file := cursorAuthFixture(t)
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			want := unavailable
			switch scenario {
			case "missing":
				must(os.Remove(file))
				want = os.ErrNotExist
			case "mode":
				must(os.Chmod(file, 0620))
			case "hardlink":
				must(os.Link(file, file+".link"))
			case "symlink":
				must(os.Rename(file, file+".other"))
				must(os.Symlink(file+".other", file))
			case "parent":
				must(os.Chmod(filepath.Dir(file), 0777))
			case "profile":
				must(os.Chmod(dir, 0755))
			case "overlap":
				dir = filepath.Dir(file)
			}
			args, rule, home, err := cursorAuthPolicy(dir)
			if !errors.Is(err, want) || args != nil || rule != "" || home != "" {
				t.Fatal("unsafe login Keychain mapping accepted", err)
			}
		})
	}
}

func TestCursorAuthSandbox(t *testing.T) {
	dir, file := cursorAuthFixture(t)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		t.Fatal(err)
	}
	for _, helper := range []string{"/usr/bin/security", "/bin/cat"} {
		args, rule, home, err := cursorAuthPolicy(dir)
		if err != nil || home != os.Getenv("HOME") {
			t.Fatal("unexpected Keychain policy", err)
		}
		// Substitute another Apple platform binary to test a successful read
		// of the synthetic file without invoking any real Keychain operation.
		rule = strings.ReplaceAll(rule, "/usr/bin/security", helper)
		args = append(args, "-D", "PROFILE="+dir, "-D", "WORK="+dir, "-D", "BINARY="+exe,
			"-p", fmt.Sprintf(profile, 1)+rule, exe, "-test.run=^TestCursorAuthSandboxHelper$")
		cmd := exec.CommandContext(t.Context(), "/usr/bin/sandbox-exec", args...)
		cmd.Dir = dir
		cmd.Env = []string{"HOME=" + home, "GATEROOK_CURSOR_TEST_FILE=" + file, "GATEROOK_CURSOR_TEST_HELPER=" + helper, "GORACE=atexit_sleep_ms=0"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("sandbox failed: %v %s", err, out)
		}
	}
}

func TestCursorAuthSandboxHelper(t *testing.T) {
	file := os.Getenv("GATEROOK_CURSOR_TEST_FILE")
	if file == "" {
		return
	}
	if _, err := os.ReadFile(file); err == nil {
		t.Fatal("runner could read the Keychain database")
	}
	if cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^$"); cmd.Run() == nil {
		t.Fatal("runner could launch another interpreter")
	}
	out, err := exec.CommandContext(t.Context(), "/bin/cat", file).Output()
	if os.Getenv("GATEROOK_CURSOR_TEST_HELPER") == "/bin/cat" {
		if err != nil || string(out) != "synthetic" {
			t.Fatal("designated helper could not read the synthetic file", err)
		}
	} else if err == nil {
		t.Fatal("unrelated Apple tool could run")
	}
}
