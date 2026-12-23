// Package gittest keeps most of the tests that start Git out of a run of their
// package. Together they start it thousands of times, and they matter after
// a change to the code that works with repositories.
package gittest

import (
	"os"
	"testing"
)

// Full skips a test unless the run asks for all tests with Git.
func Full(t *testing.T) {
	t.Helper()
	if os.Getenv("GATEROOK_TEST_GIT") != "1" {
		t.Skip("one of the many tests with Git: npm run test:git")
	}
}
