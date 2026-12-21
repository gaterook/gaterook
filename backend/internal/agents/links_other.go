//go:build !unix

package agents

import "os"

// No managed local file adapter has been qualified for this platform.
func singleLink(st os.FileInfo) bool { return false }
