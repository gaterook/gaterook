package agents

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestDesktopRejectsUnverifiedApplications(t *testing.T) {
	path := filepath.Join(temp(t), "Cursor.app")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	app := providers["cursor"].apps[0]
	if cmd, err := desktopCommand(t.Context(), path, app.identifier, app.team); err == nil || cmd != nil {
		t.Fatal("created a launch command for an unsigned directory")
	}
	if err := LaunchDesktop(t.Context(), "../app"); !errors.Is(err, unavailable) {
		t.Fatal("unexpected desktop identifier accepted")
	}
}

func TestSignedDesktopLaunchCommands(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_ACP") != "1" {
		t.Skip("requires installed signed provider apps")
	}
	for _, id := range []string{"cursor", "antigravity", "copilot", claudeID} {
		t.Run(id, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
			defer cancel()
			path, identifier, team := claudePath(), claudeBundle, anthropicTeam
			if id != claudeID {
				app, selected, ok := providers[id].desktop(ctx)
				if !ok {
					t.Fatal("unverified GUI")
				}
				path, identifier, team = selected, app.identifier, app.team
			}
			// Inspect only. Never open the GUI or read its active profile.
			cmd, err := desktopCommand(ctx, path, identifier, team)
			if err != nil || cmd.Path != "/usr/bin/open" || !slices.Equal(cmd.Args, []string{"/usr/bin/open", "-g", "-a", path}) ||
				!slices.Equal(cmd.Env, []string{"PATH=/usr/bin:/bin"}) {
				t.Fatal("untrusted desktop launch command")
			}
			if bad, err := desktopCommand(ctx, path, identifier+".other", team); bad != nil || err == nil {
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
			if err := p.validate(ctx, exe, dir); err != nil {
				t.Fatal("version or handshake failed", err)
			}
			if _, err := p.account(ctx, exe, dir); !errors.Is(err, acpLogin) {
				t.Fatal("unsigned identity probe", err)
			}
			bridge, port, err := openBridge(ctx, Request{current: func() bool { return false }}, nil)
			if err != nil {
				t.Fatal(err)
			}
			work, err := p.scratch(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(work)
			s, err := p.start(ctx, exe, dir, work, port)
			if err != nil {
				t.Fatal(err)
			}
			defer s.close()
			if _, err := s.open(ctx, work, bridge.endpoint(), ""); !errors.Is(err, acpLogin) {
				t.Fatal("session must require a verified account", err)
			}
			t.Logf("%s %s: verified application and executable, ACP v1 with HTTP MCP, signed-out profile correctly refused session/new", p.runner, p.version)
		})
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
