//go:build !unix

package grai

import "os"

func trustedOwner(st os.FileInfo) bool { return false }
