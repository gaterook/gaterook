//go:build !unix

package agents

import "os/exec"

func manageGroup(cmd *exec.Cmd) {}
func endGroup(cmd *exec.Cmd)    {}
