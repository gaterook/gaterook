package workspace

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// desktops counts how often an app of the developer would have opened.
var desktops atomic.Int64

// The tests use the Git of this computer. They do not find the GitHub CLI there:
// it would ask GitHub in the name of the person who runs them. They open no app either.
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
	openDesktop = func(context.Context, string) error { desktops.Add(1); return nil }
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}
