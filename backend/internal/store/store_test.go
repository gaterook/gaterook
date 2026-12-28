package store

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestWriter(t *testing.T) {
	root, _ := filepath.EvalSymlinks(t.TempDir())
	key := bytes.Repeat([]byte{4}, 32)
	s, e := Open(root, "alice", key)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Put("draft", 0, "protected value"); e != nil {
		t.Fatal(e)
	}
	if s.Put("draft", 0, "lost") == nil || s.Reserve("a", "run.start") != nil || s.Reserve("a", "run.start") == nil {
		t.Fatal("stale or duplicate operation accepted")
	}
	if other, e := Open(root, "alice", key); e == nil {
		other.Close()
		t.Fatal("second writer")
	}
	s.Close()
	data, _ := os.ReadFile(filepath.Join(root, "workspace.db"))
	if len(data) == 0 || bytes.Contains(data, []byte("protected value")) {
		t.Fatal("storage")
	}
	if _, e = Open(root, "bob", key); e == nil {
		t.Fatal("owner mismatch")
	}
	if _, e = Open(root, "alice", make([]byte, 32)); e == nil {
		t.Fatal("key mismatch")
	}
	s, e = Open(root, "alice", key)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	var v string
	if r, e := s.Get("draft", &v); r != 1 || e != nil || v != "protected value" {
		t.Fatal("restart")
	}
	if e = s.Put("gone", 0, "for good"); e != nil || s.Drop("gone") != nil || s.Drop("never there") != nil {
		t.Fatal("drop", e)
	}
	if r, e := s.Get("gone", &v); r != 0 || e != nil || s.Put("gone", 0, "new") != nil {
		t.Fatal("a dropped record", r, e)
	}
	s.db.Exec("UPDATE records SET revision=2 WHERE name='draft'")
	if _, e = s.Get("draft", &v); e == nil {
		t.Fatal("tampering")
	}
}

func TestNamesOfRecords(t *testing.T) {
	root, _ := filepath.EvalSymlinks(t.TempDir())
	s, e := Open(root, "alice", make([]byte, 32))
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	for _, name := range []string{"picture/b/0", "picture/a/522240", "picture/ab/0", "picture/a/0", "picture", "pictures/a", "state"} {
		if e := s.Put(name, 0, "sealed"); e != nil {
			t.Fatal(e)
		}
	}
	for prefix, want := range map[string][]string{
		"picture/":   {"picture/a/0", "picture/a/522240", "picture/ab/0", "picture/b/0"},
		"picture/a/": {"picture/a/0", "picture/a/522240"},
		"picture/%":  nil,
		"none":       nil,
	} {
		if names, e := s.Names(prefix); e != nil || !slices.Equal(names, want) {
			t.Error(prefix, names, e)
		}
	}
	if e := s.Drop("picture/a/0"); e != nil {
		t.Fatal(e)
	}
	if names, e := s.Names("picture/a/"); e != nil || !slices.Equal(names, []string{"picture/a/522240"}) {
		t.Error("lists a dropped record", names, e)
	}
}
