package agents

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCodexDiscoveryProfile(t *testing.T) {
	app := App{ID: "codex", Installed: true}
	dir := temp(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got := inspectCodexProfile(ctx, app, "", dir); got.CanSignIn || got.Ready {
		t.Fatal("cancelled probe offered sign-in")
	}
	if got := inspectCodexProfile(t.Context(), app, "", dir); !got.CanSignIn || got.Ready || got.Reason != signInRequired.Error() {
		t.Fatal("clean private profile must offer sign-in", got)
	}
	if err := os.Symlink(filepath.Join(dir, "missing"), filepath.Join(dir, "auth.json")); err != nil {
		t.Fatal(err)
	}
	if got := inspectCodexProfile(t.Context(), app, "", dir); got.CanSignIn || got.Ready {
		t.Fatal("a broken credential link is not a signed-out profile")
	}
}

func TestCodexDiscoverySession(t *testing.T) {
	const signedIn = `{"id":1,"result":{"account":{"type":"chatgpt","email":"dev@example.com"},"userId":"member"}}` + "\n"
	const models = `{"id":2,"result":{"data":[{"model":"example"}]}}`
	for _, tc := range []struct {
		name, frames string
		login, ready bool
	}{
		{"signed out", `{"id":1,"result":{"account":null,"requiresOpenaiAuth":true}}`, true, false},
		{"account unavailable", `{"id":1,"error":{"code":-32000}}`, false, false},
		{"interrupted account read", "", false, false},
		{"interrupted model list", signedIn, false, false},
		{"model list unavailable", signedIn + `{"id":2,"error":{"code":-32000}}`, false, false},
		{"ready", signedIn + models, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &session{in: new(output), out: bufio.NewScanner(strings.NewReader(tc.frames)), cancel: func() {}}
			got := inspectCodexSession(App{ID: "codex", Installed: true}, temp(t), p)
			if got.CanSignIn != tc.login || got.Ready != tc.ready || (got.Reason == "") != tc.ready {
				t.Fatal("incorrect discovery state", got)
			}
			if tc.ready {
				if got.Binding == "" || got.Account != "dev@example.com" || len(got.Models) != 1 {
					t.Fatal("missing verified account or models")
				}
			} else if got.Binding != "" || got.Account != "" || len(got.Models) != 0 {
				t.Fatal("published an unverified account")
			}
		})
	}
}
