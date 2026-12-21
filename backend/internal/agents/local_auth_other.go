//go:build !unix

package agents

func localAuth(dir, id string) (string, error) {
	return "", unavailable
}

func localAuthPolicy(dir, id string) ([]string, string, error) {
	return nil, "", unavailable
}
