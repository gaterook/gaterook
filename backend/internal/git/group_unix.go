//go:build unix

package git

import (
	"os/exec"
	"syscall"
)

// together makes a command end with everything that it started. Git leaves its
// connection to a program of its own, which goes on without it. They are asked to
// end, because the GitHub CLI can be among them: it finishes the renewal of a
// sign-in first, and loses the sign-in when it is killed.
func together(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) }
}
