package agents

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// The verified provider owns the authorization page and loopback callback.
// Use the system's default browser handler for runners honoring BROWSER.
// Never replay a printed fallback URL: many CLIs print it even after opening
// the browser successfully, and it may contain private authorization state.
func prepareBrowserLogin(ctx context.Context, cmd *exec.Cmd) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(cmd.Path) || !filepath.IsAbs(cmd.Dir) || len(cmd.Env) == 0 || cmd.Cancel == nil {
		return unavailable
	}
	cmd.Env = append(cmd.Env, "BROWSER=/usr/bin/open")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, nil, nil
	cmd.WaitDelay = 250 * time.Millisecond
	return nil
}

// keepCopilotLogin lets the CLI save its sign-in in a file of the private
// profile, as the other runners do. Without this setting it needs a Keychain,
// which the profile doesn't have, and drops the sign-in.
func keepCopilotLogin(dir string) error {
	const name = ".copilot/settings.json"
	root, err := os.OpenRoot(dir)
	if err != nil {
		return unavailable
	}
	defer root.Close()
	settings := map[string]json.RawMessage{}
	text, revision, _, err := readText(root, name)
	if err == nil && revision != "new" {
		err = json.Unmarshal([]byte(text), &settings)
	}
	if err != nil || settings == nil {
		return unavailable
	}
	settings["storeTokenPlaintext"] = json.RawMessage("true")
	b, err := json.MarshalIndent(settings, "", "  ")
	tmp := name + rand.Text()
	defer root.Remove(tmp)
	if err != nil || root.MkdirAll(".copilot", 0700) != nil || root.WriteFile(tmp, b, 0600) != nil || root.Rename(tmp, name) != nil {
		return unavailable
	}
	return nil
}

func runBrowserLogin(ctx context.Context, cmd *exec.Cmd) error {
	if err := prepareBrowserLogin(ctx, cmd); err != nil {
		return err
	}
	// Cancel only this login and its provider workers. Wait before releasing
	// the profile so a retry cannot overlap a cancelled callback listener.
	manageGroup(cmd)
	return loginResult(ctx, cmd.Run())
}

// A Cursor login may keep its callback listener alive after saving the
// account. A new file revision only triggers a signed CLI status check.
// Never read its contents or treat the file itself as proof of sign-in.
func cursorLoginHint(dir string) os.FileInfo {
	config := filepath.Join(dir, ".cursor")
	if real, err := filepath.EvalSymlinks(config); err != nil || real != config {
		return nil
	}
	if st, err := os.Lstat(config); err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return nil
	}
	st, err := os.Lstat(filepath.Join(config, "auth.json"))
	if err != nil || !st.Mode().IsRegular() || !singleLink(st) || st.Mode().Perm()&0077 != 0 ||
		st.Mode().Perm()&0400 == 0 || st.Size() == 0 {
		return nil
	}
	return st
}

func runCursorLogin(ctx context.Context, cmd *exec.Cmd, verify func(context.Context) bool) error {
	if err := prepareBrowserLogin(ctx, cmd); err != nil {
		return err
	}
	last := cursorLoginHint(cmd.Dir)
	manageGroup(cmd)
	if err := cmd.Start(); err != nil {
		return loginResult(ctx, err)
	}
	probe, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		cancel() // Stop any in-flight probe on a normal browser callback.
		done <- err
	}()
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	for {
		select {
		case err := <-done:
			return loginResult(ctx, err)
		case <-timer.C:
			current := cursorLoginHint(cmd.Dir)
			if current != nil && (last == nil || !os.SameFile(current, last) ||
				current.Size() != last.Size() || !current.ModTime().Equal(last.ModTime())) {
				last = current
				if probe.Err() == nil && verify(probe) && probe.Err() == nil {
					_ = cmd.Cancel()
					<-done
					return ctx.Err()
				}
			}
			timer.Reset(time.Second)
		}
	}
}

// agy acp --login expects a code on stdin. ACP authenticate instead
// lets the verified CLI receive the browser callback on its own listener.
func runAntigravityLogin(ctx context.Context, cmd *exec.Cmd) error {
	if err := prepareBrowserLogin(ctx, cmd); err != nil {
		return err
	}
	s, err := providers["antigravity"].startACP(ctx, cmd, func() {
		if cmd.Process != nil {
			_ = cmd.Cancel()
		}
	})
	if err == nil {
		var result struct{}
		err = s.call(ctx, "authenticate", fields{"methodId": "oauth-personal"}, &result)
		s.close()
	}
	return loginResult(ctx, err)
}

func loginResult(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return errors.New("Sign-in did not complete. Try again in AI apps.")
	}
	return nil
}

// Let Cmd.Wait own the pipe readers. A provider helper retaining a descriptor
// must not block a cancelled account probe in ReadAll before Wait can run.
func boundedOutput(cmd *exec.Cmd, limit int) ([]byte, error) {
	out := probeOutput{limit: limit}
	cmd.Stdout = &out
	manageGroup(cmd)
	cmd.WaitDelay = 250 * time.Millisecond
	exit := cmd.Run()
	if len(out.data) >= limit || errors.Is(exit, exec.ErrWaitDelay) {
		clear(out.data)
		return nil, unavailable
	}
	// A signed runner may return a nonzero exit with a signed-out status.
	return out.data, exit
}

type probeOutput struct {
	data  []byte
	limit int
}

func (o *probeOutput) Write(b []byte) (int, error) {
	o.data = append(o.data, b[:min(len(b), o.limit-len(o.data))]...)
	return len(b), nil
}
