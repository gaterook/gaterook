//go:build !unix

package git

import "os"

func diskIdentity(st os.FileInfo) string { return st.Name() }
