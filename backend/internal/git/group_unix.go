//go:build unix

package git

import (
	"os/exec"
	"syscall"
)

// together makes a command end with everything that it started. Git leaves its
// connection to a program of its own, which goes on without it.
func together(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
}
