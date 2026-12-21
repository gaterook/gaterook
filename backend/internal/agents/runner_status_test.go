package agents

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCopilotRunnerDiscoveryDistinguishesMissingAndUnverified(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS discovery")
	}
	provider := providers["copilot"]
	path := filepath.Join(t.TempDir(), "copilot")
	key := provider.id + ":executable"
	locations.Store(key, path)
	defer locations.Delete(key)
	if _, issue := provider.findRunner(t.Context(), t.TempDir()); issue != "missing" {
		t.Fatal(issue)
	}
	if err := os.WriteFile(path, []byte("untrusted"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, issue := provider.findRunner(t.Context(), t.TempDir()); issue != "unverified" {
		t.Fatal(issue)
	}
}
