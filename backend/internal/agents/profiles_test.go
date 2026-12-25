package agents

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestAccountProfiles(t *testing.T) {
	managed := App{ID: "cursor", Ready: true, Account: "work@example.org", Binding: "work"}
	local := App{ID: "cursor", Local: true, Ready: true, Account: "personal@example.org", Binding: localBinding + "personal"}
	separate := App{ID: "cursor", Extra: true, CanSignIn: true}
	empty := App{ID: "cursor", CanSignIn: true}
	extra := App{ID: "cursor", Extra: true, Ready: true, Account: "second@example.org", Binding: extraBinding + "second"}
	same := managed
	same.Account = local.Account
	unconfirmed, signedOut := App{ID: "cursor", Local: true, Installed: true}, App{ID: "cursor", Local: true, Installed: true, signedOut: true}
	offline := App{ID: "cursor", Installed: true}
	unusable := App{ID: "codex", Local: true, Installed: true, RunnerIssue: "protocol"}
	for _, tc := range []struct {
		name, binding         string
		managed, local, extra App
		primary, other        App
	}{
		{"prefer CLI", "", managed, local, separate, local, managed},
		{"first separate login", "", empty, local, App{}, local, empty},
		{"keep selected workspace", managed.Binding, managed, local, separate, managed, local},
		{"same user in two profiles", "", same, local, separate, local, separate},
		{"preserve previous chats", same.Binding, same, local, separate, same, separate},
		{"keep additional user", extra.Binding, same, local, extra, extra, local},
		{"offer second workspace", "", managed, App{}, separate, managed, separate},
		{"restore workspace while CLI missing", extra.Binding, managed, App{}, extra, extra, managed},
		{"avoid signed-out CLI", "", empty, App{Local: true}, App{}, empty, App{}},
		{"keep an unconfirmed CLI account", local.Binding, empty, unconfirmed, App{}, unconfirmed, empty},
		{"keep it without a network", local.Binding, offline, unconfirmed, App{}, unconfirmed, App{}},
		{"sign in after the CLI signed out", local.Binding, empty, signedOut, App{}, empty, App{}},
		{"no CLI account before the first connection", "", empty, unconfirmed, App{}, empty, App{}},
		{"no CLI account for a workspace connection", managed.Binding, empty, unconfirmed, App{}, empty, App{}},
		{"no sign-in to a CLI of no use", "", empty, unusable, App{}, unusable, App{}},
		{"the same for its connected account", local.Binding, empty, unusable, App{}, unusable, App{}},
		{"an account that works comes first", "", managed, unusable, App{}, managed, App{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := chooseProfiles(tc.binding, tc.managed, tc.local, tc.extra)
			if result.Binding != tc.primary.Binding || result.CanSignIn != tc.primary.CanSignIn || result.Local != tc.primary.Local ||
				(result.Alternate == nil) != (tc.other.ID == "") || result.Alternate != nil && (result.Alternate.Binding != tc.other.Binding || result.Alternate.Extra != tc.other.Extra || result.Alternate.Local != tc.other.Local || result.Alternate.CanSignIn != tc.other.CanSignIn || result.Alternate.Alternate != nil) {
				t.Fatal("unexpected primary or alternate account")
			}
		})
	}
}

func TestProfileSelectionAndLoginIsolation(t *testing.T) {
	base := filepath.Join(temp(t), "profiles", "codex")
	for _, id := range []string{"codex", "cursor", "antigravity", "copilot", claudeID} {
		seen := map[string]bool{}
		for _, path := range []string{base, CLIProfile(base), ExtraProfile(base)} {
			dir := privateProfile(id, path)
			key := sessionKey(Request{Agent: id, Profile: dir}, "same@example.org")
			if seen[key] || ProfileForBinding(base, key) != path {
				t.Fatal("profile binding collision or lost selection", id)
			}
			seen[key] = true
		}
		if !errors.Is(SignIn(t.Context(), id, CLIProfile(base)), unavailable) {
			t.Fatal("browser login offered for default credentials", id)
		}
	}
	p := providers["cursor"]
	for _, path := range []string{base, CLIProfile(base), ExtraProfile(base)} {
		dir := privateProfile("cursor", path)
		_, env := p.prepare("node", dir, p.args)
		if slices.Contains(env, "AGENT_CLI_CREDENTIAL_STORE=file") == usesCLIAccount(dir) || !slices.Contains(env, "CURSOR_CONFIG_DIR="+dir+"/.cursor") || !slices.Contains(env, "CURSOR_DATA_DIR="+dir+"/.cursor") {
			t.Fatal("unexpected Cursor data or credential directory")
		}
	}
}

func TestRejectRedirectedBrowserLogin(t *testing.T) {
	for _, name := range []string{".cursor/auth.json", antigravityAuth} {
		dir := temp(t)
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(temp(t), "other"), path); err != nil {
			t.Fatal(err)
		}
		if safeACPProfile(dir) == nil {
			t.Fatal("redirected login target accepted")
		}
	}
}
