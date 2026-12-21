//go:build unix

package upgrade

import (
	"os"
	"path/filepath"
	"syscall"
)

func PrivateDirectory(home string) error {
	path, e := filepath.EvalSymlinks(home)
	if e != nil || path != home || !filepath.IsAbs(home) {
		return Denied
	}
	info, e := os.Lstat(home)
	if e != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return Denied
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) {
		return Denied
	}
	return nil
}

func openProgram(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
