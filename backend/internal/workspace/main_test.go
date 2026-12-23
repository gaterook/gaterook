package workspace

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// The tests use the Git of this computer. They do not find the GitHub CLI there:
// it would ask GitHub in the name of the person who runs them.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "git-only-")
	if err != nil {
		panic(err)
	}
	if p, err := programs.First(context.Background(), "git"); err == nil {
		if err := os.Symlink(p.Path, filepath.Join(dir, filepath.Base(p.Path))); err != nil {
			panic(err)
		}
	}
	programs.Places = func() []string { return []string{dir} }
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}
