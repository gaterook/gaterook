//go:build unix

package agents

import (
	"os/exec"
	"syscall"
)

// Antigravity owns a session worker. A cancelled prompt must also revoke
// that worker, including on loss of the ACP control connection.
func manageGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
}

// endGroup ends what a finished command left running.
func endGroup(cmd *exec.Cmd) { syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
