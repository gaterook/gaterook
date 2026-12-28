package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestACrashLeavesItsWords(t *testing.T) {
	if root := os.Getenv("GATEROOK_TEST_CRASH"); root != "" {
		if err := keepCrashes(root); err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			panic("the reason")
		}()
		<-done
		return
	}
	root := t.TempDir()
	path := filepath.Join(root, "crash.log")
	crash := func() string {
		t.Helper()
		cmd := exec.Command(os.Args[0], "-test.run", "^TestACrashLeavesItsWords$")
		cmd.Env = append(os.Environ(), "GATEROOK_TEST_CRASH="+root)
		if cmd.Run() == nil {
			t.Fatal("it did not crash")
		}
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	crash()
	// The next start and another crash keep what is there.
	if text := crash(); strings.Count(text, "panic: the reason") != 2 || !strings.Contains(text, "main_test.go") {
		t.Fatal(text)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0600 {
		t.Error(st.Mode(), err)
	}
	if err := os.WriteFile(path, make([]byte, maxCrashes+1), 0600); err != nil {
		t.Fatal(err)
	}
	if text := crash(); strings.Count(text, "panic: the reason") != 1 || len(text) > maxCrashes {
		t.Error("it grows for ever", len(text))
	}
}
