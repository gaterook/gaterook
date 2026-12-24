package agents

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDesktopLaunchCommands(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_ACP") != "1" {
		t.Skip("requires the installed provider apps")
	}
	for _, id := range []string{"cursor", "antigravity", "copilot", claudeID} {
		t.Run(id, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
			defer cancel()
			path, identifier := claudePath(), claudeBundle
			if id != claudeID {
				app, selected, ok := providers[id].desktop(ctx)
				if !ok {
					t.Fatal("the app was not found")
				}
				path, identifier = selected, app.identifier
			}
			// Inspect only. Never open the GUI or read its active profile.
			cmd, err := desktopCommand(ctx, path, identifier)
			if err != nil || cmd.Path != "/usr/bin/open" || !slices.Equal(cmd.Args, []string{"/usr/bin/open", "-g", "-a", path}) ||
				!slices.Equal(cmd.Env, []string{"PATH=/usr/bin:/bin"}) {
				t.Fatal("untrusted desktop launch command")
			}
			if bad, err := desktopCommand(ctx, path, identifier+".other"); bad != nil || err == nil {
				t.Fatal("mismatched bundle identifier accepted")
			}
		})
	}
}

func TestIsolatedACP(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_ACP") != "1" {
		t.Skip("requires installed signed provider apps and compatible runners")
	}
	for _, id := range []string{"cursor", "antigravity", "copilot"} {
		t.Run(id, func(t *testing.T) {
			p := providers[id]
			p.hosts = nil // Absolutely no upstream connections, no prompts or sign-in.
			ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
			defer cancel()
			dir := temp(t)
			if _, _, ok := p.desktop(ctx); !ok {
				t.Fatal("unverified GUI")
			}
			var exe string
			var err error
			if supplied := os.Getenv("GATEROOK_TEST_COPILOT"); id == "copilot" && supplied != "" {
				path, e := filepath.EvalSymlinks(supplied)
				if e != nil {
					t.Fatal(e)
				}
				var ok bool
				exe, ok = p.verifyRunner(ctx, path)
				if !ok {
					t.Fatal("unverified CLI")
				}
			} else {
				exe, err = p.resolve(ctx, dir)
				if err != nil {
					t.Fatal("runner unavailable", err)
				}
			}
			if _, err := p.validate(ctx, exe, dir); err != nil {
				t.Fatal("version or handshake failed", err)
			}
			if _, err := p.account(ctx, exe, dir); !errors.Is(err, acpLogin) {
				t.Fatal("unsigned identity probe", err)
			}
			bridge, port, err := openBridge(ctx, Request{current: func() bool { return false }}, nil)
			if err != nil {
				t.Fatal(err)
			}
			work, remove, err := p.scratch(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer remove()
			s, err := p.start(ctx, exe, dir, work, port)
			if err != nil {
				t.Fatal(err)
			}
			defer s.close()
			if _, err := s.open(ctx, work, bridge.endpoint(), ""); !errors.Is(err, acpLogin) {
				t.Fatal("session must require a verified account", err)
			}
			if id == "cursor" {
				if marks, _ := filepath.Glob(filepath.Join(dir, ".cursor/projects/*/.workspace-trusted")); len(marks) != 1 || !strings.Contains(marks[0], filepath.Base(work)) {
					t.Fatal("the folder it starts in is not trusted", marks)
				}
			}
			t.Logf("%s %s: verified application and executable, ACP v1 with HTTP MCP, signed-out profile correctly refused session/new", p.runner, p.version)

			// The file that tells GateRook about another login is the one the
			// runner reads. Copilot gives the same answer for each login offline.
			login := map[string]fields{
				"cursor":      {"accessToken": "e30.e30.made-up", "refreshToken": "e30.e30.made-up"},
				"antigravity": {"auth_method": "consumer", "token": fields{"access_token": "made-up", "refresh_token": "made-up", "token_type": "Bearer", "expiry": time.Now().Add(time.Hour)}},
			}[id]
			if login == nil {
				return
			}
			if p.loginState(dir, time.Now()) != "" {
				t.Fatal("found a login in a signed-out profile")
			}
			raw, _ := json.Marshal(login)
			path := filepath.Join(dir, map[string]string{"cursor": ".cursor/auth.json", "antigravity": antigravityAuth}[id])
			if os.MkdirAll(filepath.Dir(path), 0700) != nil || os.WriteFile(path, raw, 0600) != nil {
				t.Fatal("cannot write the login")
			}
			if _, err := p.account(ctx, exe, dir); err != identityUnavailable || p.loginState(dir, time.Now()) == "" {
				t.Fatal("the runner keeps its login elsewhere", err)
			}
		})
	}
}

// The contents of the package are read again only after a change in it.
func TestCursorPackageIsKnownUntilItChanges(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_ACP") != "1" {
		t.Skip("requires the installed Cursor CLI")
	}
	p := providers["cursor"]
	node, err := p.resolve(t.Context(), temp(t))
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(temp(t), p.version)
	cloned(t, filepath.Dir(node), dir)
	script, extra := filepath.Join(dir, "index.js"), filepath.Join(dir, "extra.js")
	for _, step := range []struct {
		name   string
		change func()
		want   bool
	}{
		{"as published", func() {}, true},
		{"another bit", func() { flipped(t, script) }, false},
		{"as published again", func() { flipped(t, script) }, true},
		{"one more file", func() { os.WriteFile(extra, nil, 0600) }, false},
		{"without it", func() { os.Remove(extra) }, true},
		{"one file less", func() { os.Remove(script) }, false},
	} {
		step.change()
		for range 2 {
			start := time.Now()
			if _, ok := p.verifyRunner(t.Context(), filepath.Join(dir, "cursor-agent")); ok != step.want {
				t.Fatal(step.name)
			}
			t.Log(step.name, time.Since(start).Round(time.Millisecond/10))
		}
	}
}

func TestCopilotArchive(t *testing.T) {
	path := os.Getenv("GATEROOK_TEST_COPILOT_ARCHIVE")
	if path == "" {
		t.Skip("requires pinned npm archive")
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := unpackCopilot(file, io.Discard); err != nil {
		t.Fatal(err)
	}
}
