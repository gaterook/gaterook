//go:build !darwin

package agents

import "os"

// Without a state a check of files is never remembered.
func fileState(os.FileInfo) string { return "" }

func agyGeneration(dir string) (string, error) {
	return "", identityUnavailable
}

func agyIdentity(dir, generation string, raw []byte) (string, error) {
	return "", identityUnavailable
}
