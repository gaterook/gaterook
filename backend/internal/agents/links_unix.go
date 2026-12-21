//go:build unix

package agents

import (
	"os"
	"syscall"
)

func singleLink(st os.FileInfo) bool {
	meta, ok := st.Sys().(*syscall.Stat_t)
	return ok && meta.Nlink == 1
}
