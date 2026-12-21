//go:build unix

package agents

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Start only this test executable in an empty private directory. No
// installed app, provider profile, browser or network is used by the tests.
func loginTestCmd(t *testing.T, ctx context.Context, dir, mode string) *exec.Cmd {
	t.Helper()
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, path, "-test.run=^TestLoginHelper$")
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "GORACE=atexit_sleep_ms=0", "GATEROOK_LOGIN_HELPER=" + mode}
	return cmd
}

func TestLoginHelper(t *testing.T) {
	mode := os.Getenv("GATEROOK_LOGIN_HELPER")
	switch mode {
	case "browser", "failure":
		if os.Getenv("BROWSER") != "/usr/bin/open" || os.Getenv("GATEROOK_PARENT_VALUE") != "" {
			t.Fatal("unexpected browser environment")
		}
		if err := os.WriteFile("started", nil, 0600); err != nil {
			t.Fatal(err)
		}
		os.Stdout.WriteString("https://example.invalid/authorize?state=private-marker")
		os.Stderr.WriteString("private-marker")
		if mode == "failure" {
			os.Exit(1)
		}
	case "limit":
		os.Stdout.Write(bytes.Repeat([]byte("x"), 4096))
	case "blocking":
		// The helper retains its parent's descriptors and represents a provider
		// callback listener which must not remain alive when the user retries.
		child := loginTestCmd(t, t.Context(), os.Getenv("HOME"), "worker")
		child.Stdout, child.Stderr = os.Stdout, os.Stderr
		if err := child.Run(); err != nil {
			t.Fatal(err)
		}
	case "worker":
		f, err := os.OpenFile("listener", os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if err := unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile("ready", nil, 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(15 * time.Second)
	}
}

func TestBrowserLoginCancelReapsWorker(t *testing.T) {
	for _, mode := range []string{"login", "account-probe"} {
		t.Run(mode, func(t *testing.T) {
			dir := temp(t)
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			cmd := loginTestCmd(t, ctx, dir, "blocking")
			done := make(chan error, 1)
			go func() {
				if mode == "login" {
					done <- runBrowserLogin(ctx, cmd)
					return
				}
				_, err := boundedOutput(cmd, 65536)
				done <- err
			}()
			for {
				if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
					break
				}
				select {
				case <-ctx.Done():
					t.Fatal("provider worker did not start")
				case err := <-done:
					t.Fatal("provider exited too early", err)
				case <-time.After(10 * time.Millisecond):
				}
			}
			listener, err := os.OpenFile(filepath.Join(dir, "listener"), os.O_RDWR, 0600)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			lock := func() error { return unix.Flock(int(listener.Fd()), unix.LOCK_EX|unix.LOCK_NB) }
			if !errors.Is(lock(), unix.EWOULDBLOCK) {
				t.Fatal("missing callback listener")
			}
			cancel()
			select {
			case err := <-done:
				if err == nil || mode == "login" && !errors.Is(err, context.Canceled) || cmd.ProcessState == nil {
					t.Fatal("cancelled login did not wait", err)
				}
			case <-time.After(1500 * time.Millisecond):
				t.Fatal("cancelled sign-in did not stop")
			}
			deadline := time.Now().Add(time.Second)
			for lock() != nil {
				if time.Now().After(deadline) {
					t.Fatal("callback worker survived cancellation")
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

func TestBrowserLoginDefaultOpenerAndPrivateOutput(t *testing.T) {
	t.Setenv("GATEROOK_PARENT_VALUE", "private-marker")
	t.Setenv("BROWSER", "untrusted")
	for _, mode := range []string{"browser", "failure"} {
		dir := temp(t)
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		cmd := loginTestCmd(t, ctx, dir, mode)
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		err := runBrowserLogin(ctx, cmd)
		cancel()
		if _, e := os.Stat(filepath.Join(dir, "started")); e != nil {
			t.Fatal("did not start with the default opener")
		}
		if (err != nil) != (mode == "failure") || out.Len() != 0 || err != nil && strings.Contains(err.Error(), "private-marker") {
			t.Fatal("unexpected login output")
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if data, err := boundedOutput(loginTestCmd(t, ctx, temp(t), "limit"), 128); err == nil || len(data) != 0 {
		t.Fatal("accepted a truncated status")
	}
}

func TestSignInAlreadyCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	dir := filepath.Join(temp(t), "profile")
	for _, id := range []string{"codex", "claude-desktop", "cursor", "antigravity", "copilot"} {
		if err := SignIn(ctx, id, dir); !errors.Is(err, context.Canceled) {
			t.Fatal(id, err)
		}
	}
	if _, e := os.Stat(dir); !os.IsNotExist(e) {
		t.Fatal("opened a cancelled profile")
	}
}
