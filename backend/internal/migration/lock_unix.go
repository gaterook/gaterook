//go:build unix

package migration

import (
	"os"
	"syscall"
)

func private(_ string, f os.FileInfo) bool {
	st, ok := f.Sys().(*syscall.Stat_t)
	return ok && f.Mode().Perm()&0077 == 0 && st.Uid == uint32(os.Geteuid()) && (f.IsDir() || st.Nlink == 1)
}

// Match FileChannel.tryLock(), not BSD flock(2).
func tryLock(f *os.File) bool {
	lock := syscall.Flock_t{Type: syscall.F_WRLCK, Whence: 0, Start: 0, Len: 0}
	return syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lock) == nil
}
