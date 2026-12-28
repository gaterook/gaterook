package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A window that opens with a project of many repositories asks for more at once than there are places.
func TestRequestsWaitForTheirTurn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		places, spare := make(chan struct{}, 2), make(chan struct{}, 1)
		const all = 6
		begun := make(chan int, all)
		for i := range all {
			go func() {
				leave := enter(t.Context(), places, nil)
				if leave == nil {
					t.Error("refused", i)
					return
				}
				begun <- i
				// Each takes another time, so that one place after the other comes free.
				time.Sleep(time.Duration(i+1) * time.Second)
				leave()
			}()
			synctest.Wait()
		}
		if len(begun) != cap(places) {
			t.Fatal("at work at once:", len(begun))
		}
		// A review does not stand in this line.
		leave := enter(t.Context(), places, spare)
		if leave == nil || len(spare) != 1 {
			t.Fatal("a review waits behind the reads")
		}
		leave()
		// The developer has left the page, and the place that comes free is for the next one.
		ctx, cancel := context.WithCancel(t.Context())
		time.AfterFunc(time.Second/2, cancel)
		if at := time.Now(); enter(ctx, places, nil) != nil || time.Since(at) != time.Second/2 {
			t.Error("a cancelled request goes on waiting", time.Since(at))
		}
		time.Sleep(patience)
		synctest.Wait()
		for i := range all {
			if next := <-begun; next != i {
				t.Errorf("%d had the turn of %d", next, i)
			}
		}
		if len(places) != 0 || len(spare) != 0 {
			t.Error("a place is lost", len(places), len(spare))
		}
		// Nothing comes free. The window hears it before it gives up itself.
		places <- struct{}{}
		places <- struct{}{}
		if at := time.Now(); enter(t.Context(), places, nil) != nil || time.Since(at) != patience {
			t.Error("it waits for ever", time.Since(at))
		}
	})
}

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
