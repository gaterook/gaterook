package workspace

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/trackers"
)

func proposedTracker() trackers.Binding {
	return trackers.Binding{
		Account: trackers.Account{ID: "test-proposal", Provider: "github", Host: "github.com",
			Account: "demo", Pending: true, Method: "signin", Checked: time.Now(), Scopes: []string{"demo/app"}},
		Principal: "42", Token: "fictional-token", Containers: map[string]string{"demo/app": "1"},
	}
}

func TestBrowserTrackerReview(t *testing.T) {
	s := runWorkspace(t)
	input := []byte(`{"provider":"github"}`)
	authorize := func(ctx context.Context, provider string, another bool) ([]trackers.Binding, error) {
		if provider != "github" || another || ctx.Err() != nil {
			t.Fatal("unexpected authorization request")
		}
		return []trackers.Binding{proposedTracker()}, nil
	}
	for _, raw := range []string{`{}`, `{"provider":"file"}`, `{"provider":"jira","url":"https://example.invalid"}`, `{"provider":"github","scope":"demo/app"}`, `{"provider":"github","id":"none"}`} {
		if _, err := s.trackerSignIn(t.Context(), []byte(raw), authorize); err == nil {
			t.Fatal("untrusted authorization inputs")
		}
	}
	if _, err := s.Handle(t.Context(), "integration.begin", []byte(`{"provider":"github","method":"signin"}`)); err == nil {
		t.Fatal("public method started a browser")
	}
	got, err := s.trackerSignIn(t.Context(), input, authorize)
	if err != nil {
		t.Fatal(err)
	}
	data := encodeRun(t, got)
	if bytes.Contains(data, []byte("fictional-token")) || !bytes.Contains(data, []byte(`"pending":true`)) {
		t.Fatal("browser sign-in should expose only a pending review")
	}
	if _, err := s.binding(t.Context(), "issue.list", []byte(`{"id":"test-proposal"}`)); err == nil {
		t.Fatal("unconfirmed browser login reached issue access")
	}
	if _, err := s.Handle(t.Context(), "integration.cancel", input); err != nil {
		t.Fatal(err)
	}
	var list []trackers.Binding
	if _, err := s.DB.Get("bindings", &list); err != nil || len(list) != 0 {
		t.Fatal("pending login survived cancellation")
	}
}

func TestBrowserTrackerDiscardLateResults(t *testing.T) {
	for _, reason := range []string{"cancelled", "revoked", "changed-provider", "not-pending"} {
		t.Run(reason, func(t *testing.T) {
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			s := runWorkspace(t)
			_, err := s.trackerSignIn(ctx, []byte(`{"provider":"github"}`), func(context.Context, string, bool) ([]trackers.Binding, error) {
				b := proposedTracker()
				switch reason {
				case "cancelled":
					stop()
				case "revoked":
					if err := s.DB.Put("bindings", 0, []trackers.Binding{}); err != nil {
						t.Fatal(err)
					}
				case "changed-provider":
					b.Provider = "jira"
				case "not-pending":
					b.Pending = false
				}
				return []trackers.Binding{b}, nil
			})
			if err == nil || reason == "cancelled" && !errors.Is(err, context.Canceled) {
				t.Fatalf("unsafe result: %v", err)
			}
			var list []trackers.Binding
			if _, err := s.DB.Get("bindings", &list); err != nil || len(list) != 0 {
				t.Fatal("invalidated authorization published credentials")
			}
		})
	}
}

func TestBrowserSignInAddsAnAccountOrRenewsTheNamedOne(t *testing.T) {
	s := runWorkspace(t)
	active := proposedTracker()
	active.ID, active.Pending = "active", false
	if err := s.DB.Put("bindings", 0, []trackers.Binding{active}); err != nil {
		t.Fatal(err)
	}
	signIn := func(input, principal string) error {
		_, err := s.trackerSignIn(t.Context(), []byte(input), func(_ context.Context, _ string, another bool) ([]trackers.Binding, error) {
			if !another {
				t.Fatal("the browser does not offer another account")
			}
			b := proposedTracker()
			b.ID, b.Principal = rand.Text(), principal
			return []trackers.Binding{b}, nil
		})
		return err
	}
	replaces := func() string {
		var list []trackers.Binding
		if _, err := s.DB.Get("bindings", &list); err != nil || len(list) != 2 || list[0].ID != "active" || !list[1].Pending {
			t.Fatal("wrong accounts", err, len(list))
		}
		return list[1].Replaces
	}
	if err := signIn(`{"provider":"github","id":"active"}`, "7"); err == nil || err.Error() != "OTHER_ACCOUNT" {
		t.Fatal("somebody else took the place of an account", err)
	}
	if err := signIn(`{"provider":"github"}`, "7"); err != nil || replaces() != "" {
		t.Fatal("no second account", err)
	}
	if err := signIn(`{"provider":"github","id":"active"}`, "42"); err != nil || replaces() != "active" {
		t.Fatal("the same account cannot sign in again", err)
	}
}

func TestCancelBrowserLoginPreservesOtherAccounts(t *testing.T) {
	s := runWorkspace(t)
	active, other, manual := proposedTracker(), proposedTracker(), proposedTracker()
	active.ID, active.Pending = "active", false
	other.ID, other.Provider = "other", "jira"
	manual.ID, manual.Method = "manual", "token"
	if err := s.DB.Put("bindings", 0, []trackers.Binding{active, other, manual, proposedTracker()}); err != nil {
		t.Fatal(err)
	}
	_, err := s.Handle(t.Context(), "integration.cancel", []byte(`{"provider":"github"}`))
	var list []trackers.Binding
	if _, readErr := s.DB.Get("bindings", &list); err != nil || readErr != nil || len(list) != 3 ||
		list[0].ID != "active" || list[1].ID != "other" || list[2].ID != "manual" {
		t.Fatal("cancellation crossed the provider or login boundary")
	}
}
