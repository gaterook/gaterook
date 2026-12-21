//go:build unix

package git

import (
	"fmt"
	"os"
	"syscall"
)

func diskIdentity(st os.FileInfo) string {
	if info, ok := st.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%d/%d", info.Dev, info.Ino)
	}
	return ""
}
