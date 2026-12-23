//go:build !unix

package git

import "os/exec"

func together(cmd *exec.Cmd) {}
