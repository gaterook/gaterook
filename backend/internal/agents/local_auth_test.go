//go:build unix

package agents

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func localAuthFixture(t *testing.T, id string) (string, string, string) {
	t.Helper()
	home, dir := temp(t), filepath.Join(temp(t), "profile")
	t.Setenv("HOME", home)
	source, link := filepath.Join(home, ".codex/auth.json"), filepath.Join(dir, "auth.json")
	if id == "antigravity" {
		const name = ".gemini/antigravity-cli/antigravity-oauth-token"
		source, link = filepath.Join(home, name), filepath.Join(dir, name)
	}
	if err := os.MkdirAll(filepath.Dir(source), 0755); err != nil {
		t.Fatal(err)
	}
	return dir, source, link
}

func TestLocalAuth(t *testing.T) {
	for _, id := range []string{"codex", "antigravity"} {
		t.Run(id, func(t *testing.T) {
			dir, source, link := localAuthFixture(t, id)
			if _, err := localAuth(dir, id); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("missing credential", err)
			}
			if err := os.WriteFile(source, []byte("synthetic"), 0600); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				got, err := localAuth(dir, id)
				if got != source || err != nil {
					t.Fatal("failed to prepare private profile", err)
				}
				if target, err := os.Readlink(link); err != nil || target != source {
					t.Fatal("unexpected credential link")
				}
			}
			if err := os.Remove(source); err != nil {
				t.Fatal(err)
			}
			if args, policy, err := localAuthPolicy(dir, id); !errors.Is(err, os.ErrNotExist) || args != nil || policy != "" {
				t.Fatal("issued policy after local sign-out")
			}
			// A CLI without a sign-in is no failed check, and GateRook never signs in for it.
			app := App{ID: id, Installed: true}
			ask := func() App {
				if id == "codex" {
					return inspectCodexProfile(t.Context(), app, "", dir, CachedModels{}).withProfile(dir)
				}
				return providers[id].inspectAccount(t.Context(), "", dir, app).withProfile(dir)
			}
			dir = CLIProfile(filepath.Join(dir, id))
			if got := ask(); !got.Local || !got.signedOut || got.CanSignIn || got.Ready {
				t.Fatal("a CLI without a sign-in looks signed in", got)
			}
			if err := os.WriteFile(source, []byte("synthetic"), 0644); err != nil {
				t.Fatal(err)
			}
			if got := ask(); got.signedOut || got.CanSignIn || got.Ready {
				t.Fatal("a sign-in that others can read counts as none", got)
			}
		})
	}
}

func TestLocalAuthRejectsSubstitution(t *testing.T) {
	for _, scenario := range []string{"mode", "hardlink", "symlink", "parent", "profile", "nested", "wrong-link", "existing", "unsupported"} {
		t.Run(scenario, func(t *testing.T) {
			id := "antigravity"
			dir, source, link := localAuthFixture(t, id)
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(os.WriteFile(source, []byte("synthetic"), 0600))
			must(os.MkdirAll(filepath.Dir(link), 0700))
			other := filepath.Join(temp(t), "other")
			switch scenario {
			case "mode":
				must(os.Chmod(source, 0644))
			case "hardlink":
				must(os.Link(source, other))
			case "symlink":
				must(os.Rename(source, other))
				must(os.Symlink(other, source))
			case "parent":
				must(os.Chmod(filepath.Dir(source), 0777))
			case "profile":
				must(os.Chmod(dir, 0755))
			case "nested":
				must(os.Rename(filepath.Dir(link), other))
				must(os.Symlink(other, filepath.Dir(link)))
			case "wrong-link":
				must(os.Symlink(other, link))
			case "existing":
				must(os.WriteFile(link, []byte("separate"), 0600))
			case "unsupported":
				id = "cursor"
			}
			if got, err := localAuth(dir, id); got != "" || !errors.Is(err, unavailable) {
				t.Fatal("unsafe file mapping accepted", err)
			}
		})
	}
}

func TestCLIProfileCredentialIsolation(t *testing.T) {
	for _, id := range []string{"codex", "antigravity"} {
		t.Run(id, func(t *testing.T) {
			root, source, _ := localAuthFixture(t, id)
			base := filepath.Join(root, "codex")
			local := CLIProfile(base)
			dir := privateProfile(id, local)
			if err := SignIn(t.Context(), id, local); !errors.Is(err, unavailable) {
				t.Fatal("cannot sign in over a local profile")
			}
			if err := os.WriteFile(source, []byte("synthetic"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := checkProfile(dir); err != nil {
				t.Fatal("private local profile", err)
			}
			if !strings.HasPrefix(sessionKey(Request{Agent: id, Profile: dir}, "mock"), localBinding) {
				t.Fatal("missing local binding")
			}
			other := privateProfile(id, base)
			if err := os.Rename(dir, other); err != nil {
				t.Fatal(err)
			}
			if safeACPProfile(other) == nil {
				t.Fatal("accepted a local credential link in a separate login profile")
			}
		})
	}
}

func TestCodexCredentialRotation(t *testing.T) {
	root, source, _ := localAuthFixture(t, "codex")
	dir := CLIProfile(filepath.Join(root, "codex"))
	if err := os.WriteFile(source, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	current, err := watchCodexCredential(dir)
	if err != nil || !current() {
		t.Fatal("missing local credential", err)
	}
	if err := os.WriteFile(source+".next", []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(source+".next", source); err != nil || current() {
		t.Fatal("missed a rotated local credential", err)
	}
	current, err = watchCodexCredential(dir)
	if err != nil || !current() {
		t.Fatal("missing rotated credential", err)
	}
	if err := os.Remove(source); err != nil || current() {
		t.Fatal("missed local sign-out", err)
	}
}

func TestLocalAuthSandbox(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("requires macOS sandbox")
	}
	for _, id := range []string{"codex", "antigravity"} {
		t.Run(id, func(t *testing.T) {
			dir, source, link := localAuthFixture(t, id)
			if err := os.WriteFile(source, []byte("synthetic"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(source+".config", []byte("private"), 0600); err != nil {
				t.Fatal(err)
			}
			exe, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			exe, err = filepath.EvalSymlinks(exe)
			if err != nil {
				t.Fatal(err)
			}
			args, policy, err := localAuthPolicy(dir, id)
			if err != nil {
				t.Fatal(err)
			}
			args = append(args, "-D", "PROFILE="+dir, "-D", "WORK="+dir, "-D", "BINARY="+exe,
				"-p", fmt.Sprintf(profile, 1)+policy, exe, "-test.run=^TestLocalAuthSandboxHelper$")
			cmd := exec.CommandContext(t.Context(), "/usr/bin/sandbox-exec", args...)
			cmd.Dir = dir
			cmd.Env = []string{"HOME=" + dir, "GATEROOK_TEST_LINK=" + link, "GORACE=atexit_sleep_ms=0"}
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("sandbox failed: %v %s", err, out)
			}
		})
	}
}

func TestLocalAuthSandboxHelper(t *testing.T) {
	link := os.Getenv("GATEROOK_TEST_LINK")
	if link == "" {
		return
	}
	source, err := os.Readlink(link)
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(link); err != nil || string(data) != "synthetic" {
		t.Fatal("cannot read mapped credential", err)
	}
	if _, err := os.ReadFile(source + ".config"); err == nil {
		t.Fatal("adjacent configuration exposed")
	}
	tmp := link + ".new"
	if err := os.WriteFile(tmp, []byte("new"), 0600); err != nil {
		t.Fatal("cannot write ordinary profile data", err)
	}
	if os.WriteFile(link, nil, 0600) == nil || os.Remove(source) == nil || os.Rename(tmp, link) == nil ||
		os.Remove(link) == nil || os.Rename(filepath.Dir(link), filepath.Dir(link)+".moved") == nil {
		t.Fatal("mapped credential can be modified or replaced")
	}
}
