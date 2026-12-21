//go:build !darwin

package agents

func cursorAuthPolicy(dir string) ([]string, string, string, error) {
	return nil, "", "", unavailable
}
