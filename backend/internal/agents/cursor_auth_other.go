//go:build !darwin

package agents

func cursorAuthPolicy(dir string) ([]string, string, string, error) {
	return nil, "", "", unavailable
}

func cursorKeychain(dir string) (string, string, error) {
	return "", "", unavailable
}
