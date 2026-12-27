package workspace

import (
	"errors"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// A change of a ticket takes seconds, and it keeps the ticket systems for that long. A question for an account whose
// sign-in still counts does not wait for it, and one that needs a new token does.
func TestAQuestionDoesNotWaitForAChange(t *testing.T) {
	s := runWorkspace(t)
	jira := func(id string, expires time.Time) trackers.Binding {
		return trackers.Binding{Account: trackers.Account{ID: id, Provider: "jira", Method: "signin", Host: "acme.atlassian.net", Scopes: []string{"PAY"}}, Principal: "me", ExpiresAt: expires, Containers: map[string]string{"PAY": "10"}}
	}
	if err := s.DB.Put("bindings", 0, []trackers.Binding{jira("fresh", time.Now().Add(time.Hour)), jira("old", time.Now())}); err != nil {
		t.Fatal(err)
	}
	s.trackersMu.Lock()
	list, err := s.trackerAccounts(t.Context(), "fresh.10.7.7")
	if err != nil || len(list) != 2 {
		t.Fatal(err)
	}
	renewed := make(chan error, 1)
	go func() {
		_, err := s.trackerAccounts(t.Context(), "old.10.7.7")
		renewed <- err
	}()
	select {
	case err := <-renewed:
		t.Fatal("a renewal did not wait", err)
	case <-time.After(50 * time.Millisecond):
	}
	s.trackersMu.Unlock()
	// Without a token there is nothing to renew.
	if err := <-renewed; err == nil {
		t.Fatal("an expired sign-in counted")
	}

	if err := s.sameAccount(list, "fresh.10.7.7"); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.Put("bindings", 1, []trackers.Binding{}); err != nil {
		t.Fatal(err)
	}
	if err := s.sameAccount(list, "fresh.10.7.7"); !errors.Is(err, stale) {
		t.Fatal("an answer counted after its account was gone", err)
	}
}
