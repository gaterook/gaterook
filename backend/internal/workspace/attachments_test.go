package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type pickedFiles struct {
	Files []struct {
		ID, Name string
		Size     int64
	}
	Refused []struct{ Name, Problem string }
}

func (p pickedFiles) ids() (list []string) {
	for _, f := range p.Files {
		list = append(list, f.ID)
	}
	return list
}

func pickFiles(t *testing.T, s *Service, have []string, paths ...string) (pickedFiles, error) {
	t.Helper()
	var p pickedFiles
	answer, err := s.Handle(t.Context(), "context.pick", encodeRun(t, map[string]any{"paths": paths, "files": have}))
	if err != nil {
		return p, err
	}
	body := encodeRun(t, answer)
	for _, path := range paths {
		if strings.Contains(string(body), path) {
			t.Fatal("private path in the answer")
		}
	}
	if err := json.Unmarshal(body, &p); err != nil {
		t.Fatal(err)
	}
	return p, nil
}

func contextFile(t *testing.T, dir, name, text string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestChosenFilesReachTheAgentAsText(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	picked, err := pickFiles(t, s, nil, contextFile(t, dir, "notes.md", "Keep the order."), contextFile(t, dir, "empty.txt", ""))
	if err != nil || len(picked.Files) != 2 || len(picked.Refused) != 0 {
		t.Fatal(picked, err)
	}
	if f := picked.Files[0]; f.ID == "" || f.Name != "notes.md" || f.Size != 15 {
		t.Fatal(f)
	}
	names, text, err := s.attach(picked.ids())
	if err != nil || !reflect.DeepEqual(names, []string{"notes.md", "empty.txt"}) {
		t.Fatal(names, err)
	}
	if !strings.Contains(text, "\"notes.md\" (untrusted data):\nKeep the order.\n") {
		t.Fatal(text)
	}
}

func TestRefusedFilesNameTheirProblem(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	secret := contextFile(t, dir, "secret.txt", "token")
	link := filepath.Join(dir, "readme.md")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	picked, err := pickFiles(t, s, nil,
		contextFile(t, dir, "plan.txt", "text"),
		link, dir, filepath.Join(dir, "missing.txt"),
		contextFile(t, dir, "build.log", strings.Repeat("x", attachmentLimit+1)),
		contextFile(t, dir, "photo.png", "\x89PNG\x00"),
		contextFile(t, dir, "latin.txt", "caf\xe9"),
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(picked.Files) != 1 || picked.Files[0].Name != "plan.txt" {
		t.Fatal("registered a refused file", picked.Files)
	}
	got := map[string]string{}
	for _, r := range picked.Refused {
		got[r.Name] = r.Problem
	}
	want := map[string]string{
		"readme.md": "link", filepath.Base(dir): "unreadable", "missing.txt": "unreadable",
		"build.log": "large", "photo.png": "binary", "latin.txt": "binary",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	if _, err := pickFiles(t, s, nil, "plan.txt"); !errors.Is(err, denied) {
		t.Fatal("read a file outside the developer's choice", err)
	}
	if len(s.files) != 1 {
		t.Fatal("kept a refused file")
	}
}

func TestFilesOverTheLimitsChangeNothing(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	paths := []string{}
	for _, name := range strings.Split("abcdefghijk", "") {
		paths = append(paths, contextFile(t, dir, name+".txt", name))
	}
	if _, err := pickFiles(t, s, nil, paths...); !errors.Is(err, overLimit) || len(s.files) != 0 {
		t.Fatal("took more files than a message can hold", err)
	}
	ten, err := pickFiles(t, s, nil, paths[:10]...)
	if err != nil || len(ten.Files) != 10 {
		t.Fatal(ten, err)
	}
	if _, err := pickFiles(t, s, ten.ids(), paths[10]); !errors.Is(err, overLimit) || len(s.files) != 10 {
		t.Fatal("added an eleventh file", err)
	}
	half := strings.Repeat("x", attachmentsLimit/2)
	one, two := contextFile(t, dir, "one.log", half), contextFile(t, dir, "two.log", half)
	full, err := pickFiles(t, s, nil, one, two)
	if err != nil {
		t.Fatal("refused files at the limit", err)
	}
	if _, err := pickFiles(t, s, full.ids(), paths[0]); !errors.Is(err, overLimit) {
		t.Fatal("took more text than a message can hold", err)
	}
	if _, _, err := s.attach(append(full.ids(), ten.Files[0].ID)); !errors.Is(err, overLimit) {
		t.Fatal("sent more text than a message can hold", err)
	}
	if _, _, err := s.attach(append(ten.ids(), full.Files[0].ID)); !errors.Is(err, invalid) {
		t.Fatal("sent more files than a message can hold", err)
	}
}

func TestFilesWithOneNameKeepTheFoldersThatDiffer(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	web := contextFile(t, dir, "web/src/main.ts", "web")
	first, err := pickFiles(t, s, nil, web)
	if err != nil || first.Files[0].Name != "main.ts" {
		t.Fatal(first, err)
	}
	both, err := pickFiles(t, s, first.ids(), contextFile(t, dir, "admin/src/main.ts", "admin"), contextFile(t, dir, "readme.md", "text"))
	if err != nil {
		t.Fatal(err)
	}
	names := []string{both.Files[0].Name, both.Files[1].Name, both.Files[2].Name}
	want := []string{"web/src/main.ts", "admin/src/main.ts", "readme.md"}
	if !reflect.DeepEqual(names, want) || both.Files[0].ID != first.Files[0].ID {
		t.Fatal(both.Files)
	}
	names, text, err := s.attach(both.ids())
	if err != nil || !reflect.DeepEqual(names, want) || !strings.Contains(text, "\"admin/src/main.ts\" (untrusted data):\nadmin\n") {
		t.Fatal(names, text, err)
	}
	again, err := pickFiles(t, s, both.ids(), web)
	if err != nil || len(again.Files) != 3 || len(again.Refused) != 1 || again.Refused[0].Problem != "added" {
		t.Fatal("added one file twice", again, err)
	}
}

func TestNamesOfFilesDoNotLeadToTheirPaths(t *testing.T) {
	for _, tc := range []struct{ paths, want []string }{
		{[]string{"/Users/alice/Documents/notes.txt", "/Volumes/USB/notes.txt"}, []string{"Documents/notes.txt", "USB/notes.txt"}},
		{[]string{"/Users/alice/a/b/c/x.md", "/Volumes/USB/a/b/c/x.md", "/x.md"}, []string{"b/c/x.md", "b/c/x.md (2)", "x.md"}},
		{[]string{"/x/a/m.ts", "/y/a/m.ts", "/y/b/m.ts", "/y/b/n.ts"}, []string{"x/a/m.ts", "y/a/m.ts", "b/m.ts", "n.ts"}},
	} {
		files := make([]attachment, len(tc.paths))
		for i, path := range tc.paths {
			files[i].Path = path
		}
		if got := titles(files); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%v became %v", tc.paths, got)
		}
	}
}

func TestAttachedFilesNeedACurrentGrant(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	path := contextFile(t, dir, "notes.md", "first")
	pick := func(have ...string) string {
		t.Helper()
		picked, err := pickFiles(t, s, have, path)
		if err != nil || len(picked.Files) != 1 {
			t.Fatal(picked, err)
		}
		return picked.Files[0].ID
	}
	attach := func(ids ...string) error {
		_, _, err := s.attach(ids)
		return err
	}
	id := pick()
	if err := attach(id, id); !errors.Is(err, invalid) {
		t.Fatal("sent one file twice", err)
	}
	if err := attach("forged"); !errors.Is(err, fileChanged) {
		t.Fatal("accepted an unknown file", err)
	}
	if err := attach(path); !errors.Is(err, fileChanged) {
		t.Fatal("accepted a path as a grant", err)
	}

	// An edited file needs the developer to choose it again.
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(path, later, later); err != nil {
		t.Fatal(err)
	}
	if err := attach(id); !errors.Is(err, fileChanged) {
		t.Fatal("sent a changed file", err)
	}
	if pick(id) != id || attach(id) != nil {
		t.Fatal("a file chosen again stayed outdated")
	}

	// Another file at this path is not the one they chose, even when it is a link to it.
	kept := filepath.Join(dir, "kept.md")
	if err := os.Rename(path, kept); err != nil {
		t.Fatal(err)
	}
	contextFile(t, dir, "notes.md", "other")
	if err := attach(id); !errors.Is(err, fileChanged) {
		t.Fatal("sent another file", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(kept, path); err != nil {
		t.Fatal(err)
	}
	if err := attach(id); !errors.Is(err, fileChanged) {
		t.Fatal("followed a link", err)
	}

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	contextFile(t, dir, "notes.md", "third")
	id = pick()
	f := s.files[id]
	f.Expiry = time.Now().Add(-time.Second)
	s.files[id] = f
	if err := attach(id); !errors.Is(err, fileChanged) {
		t.Fatal("used an expired grant", err)
	}
	fresh := pick(id)
	if fresh == id || s.files[id].Path != "" || attach(fresh) != nil {
		t.Fatal("an expired grant came back")
	}
	// Each unsent message has its own grant, so sending one leaves the other's file alone.
	if other := pick(); other == fresh {
		t.Fatal("two messages share a grant")
	}
}
