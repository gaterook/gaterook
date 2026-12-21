//go:build unix

package agents

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func authOwner(st os.FileInfo) bool {
	meta, ok := st.Sys().(*syscall.Stat_t)
	return ok && int(meta.Uid) == os.Geteuid()
}

// Reject redirected or writable ancestors before creating the workspace
// path. The source path is never created or changed.
func authDirectory(path, profile string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
		return unavailable
	}
	current := "/"
	for _, part := range strings.Split(path[1:], "/") {
		current = filepath.Join(current, part)
		private := profile != "" && (current == profile || strings.HasPrefix(current, profile+"/"))
		st, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if profile == "" {
				return os.ErrNotExist
			}
			if e := os.Mkdir(current, 0700); e != nil && !os.IsExist(e) {
				return unavailable
			}
			st, err = os.Lstat(current)
		}
		if err != nil || !st.IsDir() {
			return unavailable
		}
		meta, ok := st.Sys().(*syscall.Stat_t)
		if !ok {
			return unavailable
		}
		// Root-owned sticky parents such as /private/tmp protect entries
		// against removal by unrelated users.
		systemParent := meta.Uid == 0 && current != path && !private
		if !systemParent && !authOwner(st) {
			return unavailable
		}
		if private && st.Mode().Perm()&0077 != 0 {
			return unavailable
		}
		if st.Mode().Perm()&0022 != 0 && !(systemParent && st.Mode()&os.ModeSticky != 0) {
			return unavailable
		}
	}
	return nil
}

// Only the signed provider reads the credential. Keep its configuration,
// history, plugins and hooks outside the workspace profile.
func localAuth(dir, id string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || dir == "/" || authDirectory(home, "") != nil {
		return "", unavailable
	}
	var source, link string
	switch id {
	case "codex":
		source, link = filepath.Join(home, ".codex/auth.json"), filepath.Join(dir, "auth.json")
	case "antigravity":
		source, link = filepath.Join(home, antigravityAuth), filepath.Join(dir, antigravityAuth)
	default:
		return "", unavailable
	}
	if strings.HasPrefix(source, dir+"/") {
		return "", unavailable
	}
	if err := authDirectory(filepath.Dir(source), ""); err != nil {
		return "", err
	}
	st, err := os.Lstat(source)
	if os.IsNotExist(err) {
		return "", os.ErrNotExist
	}
	if err != nil || !st.Mode().IsRegular() || !authOwner(st) || !singleLink(st) || st.Mode().Perm()&0077 != 0 || st.Mode().Perm()&0400 == 0 {
		return "", unavailable
	}
	if err := authDirectory(filepath.Dir(link), dir); err != nil {
		return "", unavailable
	}
	root, err := os.OpenRoot(filepath.Dir(link))
	if err != nil {
		return "", unavailable
	}
	defer root.Close()
	name := filepath.Base(link)
	info, err := root.Lstat(name)
	if os.IsNotExist(err) {
		if e := root.Symlink(source, name); e != nil && !os.IsExist(e) {
			return "", unavailable
		}
		info, err = root.Lstat(name)
	}
	if err != nil || info.Mode()&os.ModeSymlink == 0 || !authOwner(info) || !singleLink(info) {
		return "", unavailable
	}
	if target, err := root.Readlink(name); err != nil || target != source {
		return "", unavailable
	}
	return source, nil
}

func localAuthPolicy(dir, id string) ([]string, string, error) {
	source, err := localAuth(dir, id)
	if err != nil {
		return nil, "", err
	}
	link := filepath.Join(dir, "auth.json")
	if id == "antigravity" {
		link = filepath.Join(dir, antigravityAuth)
	}
	args := []string{"-D", "AUTH_SOURCE=" + source, "-D", "AUTH_LINK=" + link}
	return args, `(allow file-read* (literal (param "AUTH_SOURCE")))
(allow file-read-metadata (path-ancestors (param "AUTH_SOURCE")))
(deny file-write* (literal (param "AUTH_SOURCE")) (literal (param "AUTH_LINK")))
(deny file-write-unlink (path-ancestors (param "AUTH_LINK")))
`, nil
}
