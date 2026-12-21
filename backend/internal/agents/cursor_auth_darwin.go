package agents

import (
	"os"
	"path/filepath"
	"strings"
)

// Cursor's signed interpreter runs Apple's security helper against the default
// login Keychain. Only the helper may read the database. Its parent retains
// the private configuration and cannot use the fork grant to run another Node.
const cursorKeychainRule = `(define cursor-security-helper
  (require-all (process-path "/usr/bin/security") (process-attribute is-platform-binary)))
(with-filter (process-path (param "BINARY"))
  (allow process-fork)
  (deny process-exec (literal (param "BINARY")))
  (allow process-exec file-read* file-map-executable (literal "/usr/bin/security")))
(with-filter cursor-security-helper
  (allow file-read* (literal (param "USERCHAIN")))
  (deny process-fork process-exec network*))
(deny file-write* (literal (param "USERCHAIN")))
(deny file-read* (require-all (literal (param "USERCHAIN")) (require-not cursor-security-helper)))
`

func cursorAuthPolicy(dir string) ([]string, string, string, error) {
	home, err := os.UserHomeDir()
	if err != nil || authDirectory(home, "") != nil || authDirectory(dir, "") != nil {
		return nil, "", "", unavailable
	}
	keychain := filepath.Join(home, "Library", "Keychains", "login.keychain-db")
	private, err := os.Lstat(dir)
	if err != nil || private.Mode().Perm()&0077 != 0 || strings.HasPrefix(keychain, dir+"/") {
		return nil, "", "", unavailable
	}
	if err := authDirectory(filepath.Dir(keychain), ""); err != nil {
		return nil, "", "", err
	}
	st, err := os.Lstat(keychain)
	if os.IsNotExist(err) {
		return nil, "", "", os.ErrNotExist
	}
	// macOS can create a 0644 encrypted database inside the user's Library.
	if err != nil || !st.Mode().IsRegular() || !authOwner(st) || !singleLink(st) ||
		st.Mode().Perm()&0022 != 0 || st.Mode().Perm()&0400 == 0 {
		return nil, "", "", unavailable
	}
	return []string{"-D", "USERCHAIN=" + keychain}, cursorKeychainRule, home, nil
}
