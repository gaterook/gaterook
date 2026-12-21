//go:build !darwin

package agents

func agyGeneration(dir string) (string, error) {
	return "", identityUnavailable
}

func agyIdentity(dir, generation string, raw []byte) (string, error) {
	return "", identityUnavailable
}
