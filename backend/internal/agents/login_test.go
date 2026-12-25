//go:build unix

package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/gaterook/gaterook/backend/internal/disclaim"
)

// Start only this test executable in an empty private directory. No
// installed app, provider profile, browser or network is used by the tests.
// It starts the way a real sign-in does.
func loginTestCmd(t *testing.T, ctx context.Context, dir, mode string) *exec.Cmd {
	t.Helper()
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := disclaim.Command(ctx, path, "-test.run=^TestLoginHelper$")
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "GORACE=atexit_sleep_ms=0", "GATEROOK_LOGIN_HELPER=" + mode}
	return cmd
}

func TestLoginHelper(t *testing.T) {
	mode := os.Getenv("GATEROOK_LOGIN_HELPER")
	if scenario, ok := strings.CutPrefix(mode, "antigravity-"); ok {
		antigravityLoginHelper(t, scenario)
		return
	}
	switch mode {
	case "browser", "failure":
		if os.Getenv("BROWSER") != "/usr/bin/open" || os.Getenv("GATEROOK_PARENT_VALUE") != "" {
			t.Fatal("unexpected browser environment")
		}
		if err := os.WriteFile("started", nil, 0600); err != nil {
			t.Fatal(err)
		}
		os.Stdout.WriteString("https://example.invalid/authorize?state=private-marker")
		os.Stderr.WriteString("private-marker")
		if mode == "failure" {
			os.Exit(1)
		}
	case "limit":
		os.Stdout.Write(bytes.Repeat([]byte("x"), 4096))
	case "blocking":
		blockLogin(t)
	case "worker":
		f, err := os.OpenFile("listener", os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if err := unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile("ready", nil, 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(15 * time.Second)
	}
}

// The helper retains its parent's descriptors and represents a provider
// callback listener which must not remain alive when the user retries.
func blockLogin(t *testing.T) {
	child := loginTestCmd(t, t.Context(), os.Getenv("HOME"), "worker")
	child.Stdout, child.Stderr = os.Stdout, os.Stderr
	if err := child.Run(); err != nil {
		t.Fatal(err)
	}
}

func antigravityLoginHelper(t *testing.T, scenario string) {
	if os.Getenv("BROWSER") != "/usr/bin/open" || os.Getenv("GATEROOK_PARENT_VALUE") != "" {
		t.Fatal("unexpected sign-in environment")
	}
	os.Stderr.WriteString("private-marker")
	in, out := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	var initialize struct {
		ID     int
		Method string
		Params struct{ ProtocolVersion int }
	}
	if in.Decode(&initialize) != nil || initialize.ID != 1 || initialize.Method != "initialize" || initialize.Params.ProtocolVersion != 1 {
		t.Fatal("expected ACP v1 initialization")
	}
	method, version := "oauth-personal", providers["antigravity"].version
	switch scenario {
	case "wrong-method":
		method = "oauth-business"
	case "wrong-version":
		version = "0.0.0"
	}
	out.Encode(fields{"jsonrpc": "2.0", "id": 1, "result": fields{
		"protocolVersion":   1,
		"agentInfo":         fields{"name": "Antigravity ACP Server", "version": version},
		"authMethods":       []fields{{"id": method}},
		"agentCapabilities": fields{"mcpCapabilities": fields{"http": true}},
	}})
	var auth struct {
		ID     int
		Method string
		Params fields
	}
	if in.Decode(&auth) != nil || auth.Method != "authenticate" || auth.ID != 2 || len(auth.Params) != 1 || auth.Params["methodId"] != "oauth-personal" {
		t.Fatal("expected provider-owned Google sign-in")
	}
	if err := os.WriteFile("authenticate", nil, 0600); err != nil {
		t.Fatal(err)
	}
	switch scenario {
	case "blocking":
		blockLogin(t)
	case "error":
		out.Encode(fields{"jsonrpc": "2.0", "id": 2, "error": fields{"code": -32603, "message": "private-marker"}})
	case "wrong-id":
		out.Encode(fields{"jsonrpc": "2.0", "id": 1, "result": fields{}})
	case "logout":
		out.Encode(fields{"jsonrpc": "2.0", "method": "auth/logout"})
		out.Encode(fields{"jsonrpc": "2.0", "id": 2, "result": fields{}})
	default:
		out.Encode(fields{"jsonrpc": "2.0", "method": "account/updated", "params": fields{"name": "private-marker"}})
		if scenario != "no-reply" {
			out.Encode(fields{"jsonrpc": "2.0", "id": 2, "result": fields{}})
		}
	}
}

func TestAntigravityLogin(t *testing.T) {
	p := providers["antigravity"]
	if !slices.Equal(p.login, []string{"acp", "--process-per-session", "--disable-telemetry", "--include-default-customizations=false"}) {
		t.Fatal("expected ACP browser flow without terminal login")
	}
	t.Setenv("GATEROOK_PARENT_VALUE", "private-marker")
	for _, scenario := range []string{"success", "wrong-method", "wrong-version", "error", "wrong-id", "logout", "no-reply"} {
		t.Run(scenario, func(t *testing.T) {
			dir := temp(t)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			cmd := loginTestCmd(t, ctx, dir, "antigravity-"+scenario)
			var out bytes.Buffer
			cmd.Stdout, cmd.Stderr = &out, &out
			err := runAntigravityLogin(ctx, cmd)
			if out.Len() != 0 || err != nil && strings.Contains(err.Error(), "private-marker") {
				t.Fatal("login details escaped")
			}
			if (err == nil) != (scenario == "success") || ctx.Err() != nil || cmd.ProcessState == nil {
				t.Fatal("unexpected login result", err)
			}
			_, e := os.Stat(filepath.Join(dir, "authenticate"))
			if (e == nil) != (scenario != "wrong-method" && scenario != "wrong-version") {
				t.Fatal("authentication must follow a verified handshake")
			}
		})
	}
}

// Nothing but the handshake reaches a runner of another version.
func TestStartRefusesAnotherVersion(t *testing.T) {
	dir := temp(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	cmd := loginTestCmd(t, ctx, dir, "antigravity-wrong-version")
	cmd.Env = append(cmd.Env, "BROWSER=/usr/bin/open")
	s, err := providers["antigravity"].startACP(ctx, cmd, cancel)
	if s != nil || !errors.Is(err, unavailable) || cmd.ProcessState == nil {
		t.Fatal("started another version", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "authenticate")); !os.IsNotExist(err) {
		t.Fatal("sent more than the handshake", err)
	}
}

func TestCursorLoginWaitsForFreshAccount(t *testing.T) {
	dir := temp(t)
	config := filepath.Join(dir, ".cursor")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(config, "auth.json"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("existing")
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := loginTestCmd(t, ctx, dir, "blocking")
	probed, done := make(chan int, 3), make(chan error, 1)
	go func() {
		calls := 0
		done <- runCursorLogin(ctx, cmd, func(context.Context) bool {
			calls++
			probed <- calls
			return calls == 2
		})
	}()
	wait := func(d time.Duration, want int) {
		t.Helper()
		select {
		case n := <-probed:
			if n != want {
				t.Fatalf("unexpected status check %d", n)
			}
		case err := <-done:
			t.Fatal("finished without a verified account", err)
		case <-time.After(d):
			if want != 0 {
				t.Fatal("no status check for changed credentials")
			}
		}
	}
	wait(1200*time.Millisecond, 0)
	write("incomplete")
	wait(2500*time.Millisecond, 1)
	wait(1200*time.Millisecond, 0)
	write("confirmed")
	if err := <-done; err != nil || cmd.ProcessState == nil {
		t.Fatal("verified login did not reap the runner", err)
	}
	if len(probed) != 1 || <-probed != 2 {
		t.Fatal("missing verification")
	}
	listener, err := os.Open(filepath.Join(dir, "listener"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	deadline := time.Now().Add(time.Second)
	for unix.Flock(int(listener.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		if time.Now().After(deadline) {
			t.Fatal("verified sign-in left a callback worker running")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestCursorLoginRejectsUnsafeHints(t *testing.T) {
	dir := temp(t)
	folder := filepath.Join(dir, ".cursor")
	file := filepath.Join(folder, "auth.json")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	reject := func() {
		t.Helper()
		if cursorLoginHint(dir) != nil {
			t.Fatal("accepted unsafe login hint")
		}
	}
	must(os.Mkdir(folder, 0700))
	must(os.WriteFile(file, nil, 0600))
	reject()
	must(os.WriteFile(file, []byte("synthetic"), 0600))
	must(os.Chmod(file, 0644))
	reject()
	must(os.Chmod(file, 0600))
	must(os.Chmod(folder, 0755))
	reject()
	must(os.Chmod(folder, 0700))
	must(os.Link(file, file+".other"))
	reject()
	must(os.Remove(file))
	must(os.Symlink(file+".other", file))
	reject()
	must(os.Remove(file))
	must(os.Rename(file+".other", file))
	must(os.Rename(folder, folder+".other"))
	must(os.Symlink(folder+".other", folder))
	reject()
}

func TestBrowserLoginCancelReapsWorker(t *testing.T) {
	for _, mode := range []string{"login", "cursor", "antigravity", "account-probe"} {
		t.Run(mode, func(t *testing.T) {
			dir := temp(t)
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			helper := "blocking"
			if mode == "antigravity" {
				helper = "antigravity-blocking"
			}
			cmd := loginTestCmd(t, ctx, dir, helper)
			done := make(chan error, 1)
			go func() {
				switch mode {
				case "login":
					done <- runBrowserLogin(ctx, cmd)
				case "cursor":
					done <- runCursorLogin(ctx, cmd, func(context.Context) bool { return true })
				case "antigravity":
					done <- runAntigravityLogin(ctx, cmd)
				default:
					_, err := boundedOutput(cmd, 65536)
					done <- err
				}
			}()
			for {
				if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
					break
				}
				select {
				case <-ctx.Done():
					t.Fatal("provider worker did not start")
				case err := <-done:
					t.Fatal("provider exited too early", err)
				case <-time.After(10 * time.Millisecond):
				}
			}
			listener, err := os.OpenFile(filepath.Join(dir, "listener"), os.O_RDWR, 0600)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			lock := func() error { return unix.Flock(int(listener.Fd()), unix.LOCK_EX|unix.LOCK_NB) }
			if !errors.Is(lock(), unix.EWOULDBLOCK) {
				t.Fatal("missing callback listener")
			}
			cancel()
			select {
			case err := <-done:
				if err == nil || mode != "account-probe" && !errors.Is(err, context.Canceled) || cmd.ProcessState == nil {
					t.Fatal("cancelled login did not wait", err)
				}
			case <-time.After(1500 * time.Millisecond):
				t.Fatal("cancelled sign-in did not stop")
			}
			deadline := time.Now().Add(time.Second)
			for lock() != nil {
				if time.Now().After(deadline) {
					t.Fatal("callback worker survived cancellation")
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

func TestBrowserLoginDefaultOpenerAndPrivateOutput(t *testing.T) {
	t.Setenv("GATEROOK_PARENT_VALUE", "private-marker")
	t.Setenv("BROWSER", "untrusted")
	for _, mode := range []string{"browser", "failure"} {
		dir := temp(t)
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		cmd := loginTestCmd(t, ctx, dir, mode)
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		err := runBrowserLogin(ctx, cmd)
		cancel()
		if _, e := os.Stat(filepath.Join(dir, "started")); e != nil {
			t.Fatal("did not start with the default opener")
		}
		if (err != nil) != (mode == "failure") || out.Len() != 0 || err != nil && strings.Contains(err.Error(), "private-marker") {
			t.Fatal("unexpected login output")
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if data, err := boundedOutput(loginTestCmd(t, ctx, temp(t), "limit"), 128); err == nil || len(data) != 0 {
		t.Fatal("accepted a truncated status")
	}
}

func TestCopilotKeepsItsSignInInItsProfile(t *testing.T) {
	const name = ".copilot/settings.json"
	write := func(path, text string) {
		t.Helper()
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0700), os.WriteFile(path, []byte(text), 0600)); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct{ name, before, model string }{
		{"a new profile", "", ""},
		{"other settings", `{"model":"made-up","storeTokenPlaintext":false}`, "made-up"},
	} {
		dir := temp(t)
		if tc.before != "" {
			write(filepath.Join(dir, name), tc.before)
		}
		if err := keepCopilotLogin(dir); err != nil {
			t.Fatal(tc.name, err)
		}
		var got struct {
			Model               string
			StoreTokenPlaintext bool
		}
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || json.Unmarshal(b, &got) != nil || !got.StoreTokenPlaintext || got.Model != tc.model {
			t.Error(tc.name, err, string(b))
		}
		folder, _ := os.Stat(filepath.Join(dir, ".copilot"))
		file, _ := os.Stat(filepath.Join(dir, name))
		if left, _ := os.ReadDir(filepath.Join(dir, ".copilot")); folder.Mode().Perm()&0077 != 0 || file.Mode().Perm() != 0600 || len(left) != 1 {
			t.Error(tc.name, folder.Mode(), file.Mode(), left)
		}
	}
	for _, tc := range []struct {
		name    string
		prepare func(dir, elsewhere string) error
	}{
		{"unreadable settings", func(dir, _ string) error { return os.WriteFile(filepath.Join(dir, name), []byte("{"), 0600) }},
		{"no object", func(dir, _ string) error { return os.WriteFile(filepath.Join(dir, name), []byte("null"), 0600) }},
		{"a link in place of the settings", func(dir, elsewhere string) error {
			return os.Symlink(filepath.Join(elsewhere, "other.json"), filepath.Join(dir, name))
		}},
		{"a link in place of the folder", func(dir, elsewhere string) error {
			return errors.Join(os.Remove(filepath.Join(dir, ".copilot")), os.Symlink(elsewhere, filepath.Join(dir, ".copilot")))
		}},
	} {
		dir, elsewhere := temp(t), temp(t)
		write(filepath.Join(elsewhere, "other.json"), "{}")
		if err := errors.Join(os.Mkdir(filepath.Join(dir, ".copilot"), 0700), tc.prepare(dir, elsewhere)); err != nil {
			t.Fatal(err)
		}
		if err := keepCopilotLogin(dir); err == nil {
			t.Error("accepted", tc.name)
		}
		other, _ := os.ReadFile(filepath.Join(elsewhere, "other.json"))
		if left, _ := os.ReadDir(elsewhere); len(left) != 1 || string(other) != "{}" {
			t.Error(tc.name, "changed something outside the profile", left)
		}
	}
}

func TestSignInAlreadyCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	dir := filepath.Join(temp(t), "profile")
	for _, id := range []string{"codex", "claude-desktop", "cursor", "antigravity", "copilot"} {
		if err := SignIn(ctx, id, dir); !errors.Is(err, context.Canceled) {
			t.Fatal(id, err)
		}
	}
	if _, e := os.Stat(dir); !os.IsNotExist(e) {
		t.Fatal("opened a cancelled profile")
	}
}
