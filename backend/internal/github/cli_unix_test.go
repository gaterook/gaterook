//go:build unix

package github

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The GitHub CLI can be renewing the sign-in when a push has to end.
func TestTheSignInOutlivesAPush(t *testing.T) {
	if to, err := os.Readlink("/private/var/select/sh"); err != nil || to != "/bin/bash" {
		t.Skip("The shell of this computer cannot keep the program apart.")
	}
	dir := stand(t, `echo > started
until [ -e renewed ]; do /bin/sleep 0.05; done
echo > kept
`)
	until := func(name string) {
		t.Helper()
		for began := time.Now(); ; time.Sleep(10 * time.Millisecond) {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				return
			}
			if time.Since(began) > 10*time.Second {
				t.Fatal("no", name)
			}
		}
	}
	settings, env := one(t).Credentials("alex")
	_, helper, _ := strings.Cut(settings[0], "=!")
	push := exec.Command("/bin/sh", "-c", helper+" get")
	push.Env = env
	push.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := push.Start(); err != nil {
		t.Fatal(err)
	}
	until("started")
	if err := syscall.Kill(-push.Process.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if push.Wait() == nil {
		t.Fatal("the push goes on")
	}
	// A program that got the signal would be gone by now.
	time.Sleep(200 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(dir, "renewed"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	until("kept")
}
