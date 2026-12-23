//go:build !unix

package agents

import "os/exec"

func manageGroup(cmd *exec.Cmd)    {}
func askGroup(cmd *exec.Cmd) error { return cmd.Process.Kill() }
func endGroup(cmd *exec.Cmd)       {}
