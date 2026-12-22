package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

func TestIndependentIndexConsentAndRevocation(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	first, _ := setupRepository(t)
	second, _ := setupRepository(t)
	ctx := t.Context()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	for id, root := range map[string]string{"first": first, "second": second} {
		repo, err := git.Inspect(ctx, root)
		if err != nil {
			t.Fatal(err)
		}
		st.Roots[id] = folder{Path: root, Name: id, Identity: repo.Identity()}
	}
	st.Projects = []Project{{ID: "project", Revision: 1, Folders: []string{"first", "second"}}}
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	index := func(id string, enabled bool) (any, error) {
		return s.index(ctx, "repository.index", encodeRun(t, map[string]any{"id": id, "enabled": enabled}))
	}
	search := func(id, query string) ([]string, error) {
		v, e := s.index(ctx, "repository.search", encodeRun(t, map[string]any{"id": id, "query": query}))
		if e != nil {
			return nil, e
		}
		return v.([]string), nil
	}
	commit := func() {
		t.Helper()
		for _, args := range [][]string{{"add", "."}, {"commit", "-m", "update"}} {
			c := exec.CommandContext(ctx, "/usr/bin/git", args...)
			c.Dir = first
			c.Env = []string{"PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull}
			if err := c.Run(); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := search("first", ""); !errors.Is(err, denied) {
		t.Fatal("implicit permission", err)
	}
	if _, err := index("ungranted", true); !errors.Is(err, denied) {
		t.Fatal("unknown folder", err)
	}
	for i := 0; i < 35; i++ {
		if err := os.WriteFile(filepath.Join(first, fmt.Sprintf("file-%d.txt", i)), []byte("private fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	commit()
	res, err := index("first", true)
	if err != nil || res.(map[string]any)["count"] != 35 {
		t.Fatal(res, err)
	}
	if status := s.indexStatus(st); !status["first"] || status["second"] {
		t.Fatal(status)
	}
	if _, err := search("second", ""); !errors.Is(err, denied) {
		t.Fatal("permission shared between folders", err)
	}
	if paths, err := search("first", "FILE"); err != nil || len(paths) != 30 {
		t.Fatal(paths, err)
	}
	if paths, err := search("first", "private fixture"); err != nil || len(paths) != 0 {
		t.Fatal("content indexed", paths, err)
	}
	if err := os.WriteFile(filepath.Join(first, "new.txt"), []byte(""), 0600); err != nil {
		t.Fatal(err)
	}
	commit()
	if paths, err := search("first", "new."); err != nil || !slices.Equal(paths, []string{"new.txt"}) {
		t.Fatal("stale index", paths, err)
	}
	if err := os.Rename(first, first+"-original"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Rename(first+"-original", first) })
	if err := os.Symlink(second, first); err != nil {
		t.Fatal(err)
	}
	if _, err := search("first", "file"); !errors.Is(err, stale) {
		t.Fatal("released a substituted index", err)
	}
	if err := os.Remove(first); err != nil {
		t.Fatal(err)
	}
	pending, cancel := context.WithCancel(ctx)
	defer cancel()
	s.indexing["first"] = &indexJob{cancel: cancel}
	if _, err := index("first", false); err != nil {
		t.Fatal("revocation needs repository access", err)
	}
	if pending.Err() == nil || s.indexStatus(st)["first"] {
		t.Fatal("read remained authorized")
	}
	if _, err := search("first", "file"); !errors.Is(err, denied) {
		t.Fatal("cached path released after revocation", err)
	}
}
