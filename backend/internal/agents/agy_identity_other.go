//go:build !darwin

package agents

import "os"

// Without a state a check of files is never remembered.
func fileState(os.FileInfo) string { return "" }

type agyLogin struct{}

func (agyLogin) account() string { return "" }

func readAgyLogin(string) (agyLogin, error) { return agyLogin{}, identityUnavailable }

func agyIdentity(string, agyLogin, []byte) (string, error) {
	return "", identityUnavailable
}
