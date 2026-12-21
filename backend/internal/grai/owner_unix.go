//go:build unix

package grai

import (
	"os"
	"syscall"
)

func trustedOwner(st os.FileInfo) bool {
	meta, ok := st.Sys().(*syscall.Stat_t)
	return ok && (meta.Uid == 0 || int(meta.Uid) == os.Getuid())
}
