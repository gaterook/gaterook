package agents

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"time"
)

// The verified provider owns the authorization page and loopback callback.
// Use the system's default browser handler for runners honoring BROWSER.
// Never replay a printed fallback URL: many CLIs print it even after opening
// the browser successfully, and it may contain private authorization state.
func runBrowserLogin(ctx context.Context, cmd *exec.Cmd) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(cmd.Path) || !filepath.IsAbs(cmd.Dir) || len(cmd.Env) == 0 || cmd.Cancel == nil {
		return unavailable
	}
	cmd.Env = append(cmd.Env, "BROWSER=/usr/bin/open")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, nil, nil
	// Cancel only this login and its provider workers. Wait before releasing
	// the profile so a retry cannot overlap a cancelled callback listener.
	manageGroup(cmd)
	cmd.WaitDelay = 250 * time.Millisecond
	err := cmd.Run()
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
