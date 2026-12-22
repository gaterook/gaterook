package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

func TestConnectAgent(t *testing.T) {
	ready := agents.App{ID: "cursor", Installed: true, Desktop: true, Ready: true, Account: "dev@example.org", Binding: "private-binding"}
	for _, tc := range []struct {
		name, expected, failure string
		loginErr                error
	}{
		{name: "browser"},
		{name: "account", expected: ready.Account},
		{name: "changed", expected: "other@example.org", failure: "STALE"},
		{name: "already signed in", loginErr: agents.ErrSignInStale, failure: "STALE"},
		{name: "timeout", loginErr: context.DeadlineExceeded, failure: "EXPIRED"},
		{name: "provider error", loginErr: errors.New("private-marker"), failure: "AUTH_REQUIRED"},
		{name: "wrong provider", failure: "DENIED"},
		{name: "unknown identity", failure: "ACCOUNT_UNVERIFIED"},
		{name: "missing binding", failure: "ACCOUNT_UNVERIFIED"},
		{name: "cancelled", failure: context.Canceled.Error()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			logins, checks := 0, 0
			login := func(_ context.Context, id string, profile ...string) error {
				logins++
				if id != ready.ID || len(profile) != 1 || profile[0] != "profile" {
					t.Fatal("unexpected login target")
				}
				return tc.loginErr
			}
			inspect := func(_ context.Context, id string, profile ...string) agents.App {
				checks++
				if id != ready.ID || len(profile) != 1 || profile[0] != "profile" || tc.expected == "" && logins != 1 {
					t.Fatal("unexpected inspection")
				}
				app := ready
				switch tc.name {
				case "wrong provider":
					app.ID = "copilot"
				case "unknown identity":
					app.Account = ""
				case "missing binding":
					app.Binding = ""
				case "cancelled":
					cancel()
				}
				return app
			}
			got, err := connectAgent(ctx, ready.ID, tc.expected, "profile", login, inspect)
			if logins > 1 || (logins == 1) != (tc.expected == "") || checks > 1 || (checks == 1) != (tc.loginErr == nil) {
				t.Fatal("unexpected login or verification count", logins, checks)
			}
			if tc.failure != "" {
				if err == nil || err.Error() != tc.failure || got.Binding != "" {
					t.Fatal("failed verification returned the wrong outcome", err)
				}
				return
			}
			if err != nil || got.Binding != ready.Binding || got.Account != ready.Account || bytes.Contains(encodeRun(t, got), []byte(ready.Binding)) {
				t.Fatal("invalid connection result", err)
			}
		})
	}
}

func TestAgentDiscoveryScope(t *testing.T) {
	s := runWorkspace(t)
	for _, raw := range []string{`{"id":"unknown"}`, `{"id":null}`, `{"id":""}`, `{"id":"cursor","ID":"copilot"}`, `{"id":"cursor","path":"ignored"}`} {
		if _, err := s.Handle(t.Context(), "agent.list", []byte(raw)); !errors.Is(err, invalid) {
			t.Fatal("accepted invalid provider selection")
		}
	}
	for _, raw := range []string{`{"id":"unknown","account":""}`, `{"id":"cursor"}`, `{"id":"cursor","account":null}`, `{"id":"cursor","account":"","url":"https://example.invalid"}`} {
		if _, err := s.Handle(t.Context(), "agent.connect", []byte(raw)); !errors.Is(err, invalid) {
			t.Fatal("accepted invalid sign-in request")
		}
	}
	// A cancelled inspection exercises selection without starting an installed runner.
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	result, err := s.listAgents(ctx, []byte(`{"id":"cursor"}`), false)
	if err != nil || len(result) != 1 || result[0].ID != "cursor" || result[0].Ready || result[0].CanSignIn {
		t.Fatal("unexpected scoped scan result", err)
	}
}

func TestStartupConnections(t *testing.T) {
	ready := agents.App{ID: "cursor", Installed: true, Desktop: true, Ready: true, Local: true, Account: "dev@example.org", Binding: "cli:user"}
	for _, tc := range []string{"first launch", "already connected", "explicit disconnect", "new account", "signed out", "missing identity", "no runner", "additional", "read only", "cancelled"} {
		t.Run(tc, func(t *testing.T) {
			s := runWorkspace(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			review := ready
			request := func(row agents.App, startup bool) agents.App {
				t.Helper()
				rows, err := s.applyDiscovery(ctx, []agents.App{row}, startup, nil)
				if ctx.Err() != nil && errors.Is(err, context.Canceled) {
					return agents.App{}
				}
				if err != nil || len(rows) != 1 {
					t.Fatal(err)
				}
				return rows[0]
			}
			wantBinding := ""
			switch tc {
			case "first launch":
				wantBinding = ready.Binding
			case "already connected", "new account", "explicit disconnect":
				if !request(ready, true).Connected {
					t.Fatal("startup account was not connected")
				}
				wantBinding = ready.Binding
				if tc == "new account" {
					review.Binding = "cli:changed"
					review.Account = "other@example.org"
				}
				if tc == "explicit disconnect" {
					if _, err := s.Handle(ctx, "agent.disconnect", []byte(`{"id":"cursor"}`)); err != nil {
						t.Fatal(err)
					}
					wantBinding = ""
				}
			case "signed out":
				review.Ready = false
				review.CanSignIn = true
			case "missing identity":
				review.Account = ""
			case "no runner":
				review.Desktop = false
			case "additional":
				review.Local = false
				review.Extra = true
			case "cancelled":
				cancel()
			}
			result := request(review, tc != "read only")
			st, _, err := s.read()
			if err != nil || result.Connected != (wantBinding != "") || st.Connected[ready.ID] != result.Connected || st.Bindings[ready.ID] != wantBinding || result.Reconnect != (tc == "new account") {
				t.Fatal("startup replaced an existing choice or returned stale state", err)
			}
		})
	}
}

func TestAgentProfileInput(t *testing.T) {
	s := runWorkspace(t)
	for _, raw := range []string{`{}`, `{"id":"cursor","account":"someone"}`, `{"id":"cursor","local":true}`} {
		if _, err := s.Handle(t.Context(), "private.agent.startup", []byte(raw)); !errors.Is(err, invalid) {
			t.Fatal("accepted unscoped startup")
		}
	}
	for _, raw := range []string{`{"id":"cursor","account":"","local":true}`, `{"id":"cursor","account":"a","local":true,"extra":true}`, `{"id":"cursor","account":"a","profile":"other"}`, `{"id":"copilot","account":"a","local":true}`} {
		if _, err := s.Handle(t.Context(), "agent.connect", []byte(raw)); !errors.Is(err, invalid) {
			t.Fatal("accepted unsupported login selection")
		}
	}
	if _, err := s.Handle(t.Context(), "agent.switch", []byte(`{"id":"cursor"}`)); !errors.Is(err, denied) {
		t.Fatal("switch must originate from a trusted desktop choice")
	}
}

func TestSnapshotShowsOriginalAccountRequired(t *testing.T) {
	st := state{Connected: map[string]bool{"cursor": true}, Bindings: map[string]string{"cursor": "extra:second"},
		Runs: []run{{Binding: "cli:first", summary: summary{ID: "old", Agent: "cursor"}}, {Binding: "extra:second", summary: summary{ID: "new", Agent: "cursor"}}}}
	raw := encodeRun(t, st.snapshot(t.TempDir(), nil, nil)["runs"])
	var rows []struct{ AccountMismatch bool }
	if json.Unmarshal(raw, &rows) != nil || len(rows) != 2 || !rows[0].AccountMismatch || rows[1].AccountMismatch || bytes.Contains(raw, []byte("cli:first")) {
		t.Fatal("wrong account compatibility or leaked binding")
	}
}
