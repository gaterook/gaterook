//go:build unix

package grai

import (
	"fmt"
	"os"
	"syscall"
)

func trustedOwner(st os.FileInfo) bool {
	meta, ok := st.Sys().(*syscall.Stat_t)
	return ok && (meta.Uid == 0 || int(meta.Uid) == os.Getuid())
}

func fileIdentity(st os.FileInfo) string {
	if meta, ok := st.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%d:%d", meta.Dev, meta.Ino)
	}
	return ""
}
