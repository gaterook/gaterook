//go:build !darwin || !cgo

package disclaim

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
)

// Command is exec.CommandContext on other systems, where a program gets no permission
// from the one that starts it.
func Command(ctx context.Context, path string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, path, args...)
	if runtime.GOOS == "darwin" {
		cmd.Err = errors.New("This build cannot withhold the permissions of GateRook. Build it with cgo.")
	}
	return cmd
}
