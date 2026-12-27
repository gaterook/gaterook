package agents

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGuideEditsShareRevisionsAndPermissionsWithFileTools(t *testing.T) {
	ctx := t.Context()
	req := Request{Profile: temp(t), Directories: []string{temp(t)}}
	dirs, err := openRoots(req)
	if err != nil {
		t.Fatal(err)
	}
	defer dirs.close()
	dir := dirs[0]
	read := func() Instructions {
		t.Helper()
		file, err := ReadInstructions(dir)
		if err != nil {
			t.Fatal(err)
		}
		return file
	}
	first := read()
	if first.Name != "AGENTS.md" || first.Revision != "new" {
		t.Fatal(first)
	}
	const initial = "Run the tests."
	if err := first.Save(ctx, dir, initial); err != nil {
		t.Fatal(err)
	}
	seen := read()
	write := func() error {
		args, _ := json.Marshal(fields{"root": 0, "path": seen.Name, "text": "Run make test.", "revision": seen.Revision})
		_, err := invokeTool(ctx, req, dirs, "workspace_write", args)
		return err
	}
	if write() == nil {
		t.Fatal("a test edited the guide")
	}
	req.Confirm = func(context.Context, Edit) bool { return false }
	if write() == nil || read().Text != initial {
		t.Fatal("a denied change was applied")
	}
	req.Confirm = func(_ context.Context, e Edit) bool {
		return strings.Contains(e.Title, seen.Name) && e.Before == initial && e.After == "Run make test."
	}
	if err := write(); err != nil {
		t.Fatal(err)
	}
	if seen.Save(ctx, dir, "old draft") == nil || read().Text != "Run make test." {
		t.Fatal("a stale editor overwrote an agent")
	}
	if err := dir.WriteFile("CLAUDE.md", []byte("Claude"), 0600); err != nil || read().Name != "AGENTS.md" {
		t.Fatal("AGENTS.md has priority", err)
	}
	if err := dir.Remove("AGENTS.md"); err != nil || read().Name != "CLAUDE.md" {
		t.Fatal("the existing Claude guide was missed", err)
	}
}

func TestGuideNeverReadsThroughLinks(t *testing.T) {
	root := temp(t)
	dir, err := os.OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	outside := filepath.Join(temp(t), "outside")
	if err := os.WriteFile(outside, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, link := range []func(string, string) error{os.Symlink, os.Link} {
		path := filepath.Join(root, "AGENTS.md")
		if err := link(outside, path); err != nil {
			t.Fatal(err)
		}
		if guide, err := ReadInstructions(dir); err == nil || guide.Text != "" {
			t.Fatal("read a link")
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
}
