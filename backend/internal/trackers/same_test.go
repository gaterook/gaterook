package trackers

import (
	"testing"
	"time"
)

// An answer counts only for the account that was asked. A renewed sign-in is still that account.
func TestTheSameAccount(t *testing.T) {
	account := Binding{Account: Account{ID: "a", Provider: "jira", Method: "signin", Host: "acme.atlassian.net", Scopes: []string{"PAY"}}, Principal: "me", CloudID: "cloud", Token: "old", RefreshToken: "older", ExpiresAt: time.Now().Add(time.Hour), Containers: map[string]string{"PAY": "10"}}
	other := Binding{Account: Account{ID: "b", Provider: "github"}, Principal: "me"}
	for name, test := range map[string]struct {
		change func(*Binding)
		want   bool
	}{
		"nothing changed": {func(*Binding) {}, true},
		"a renewed sign-in": {func(b *Binding) {
			b.Token, b.RefreshToken, b.ExpiresAt, b.Checked = "new", "newer", time.Now().Add(2*time.Hour), time.Now()
		}, true},
		"another person":     {func(b *Binding) { b.Principal = "somebody else" }, false},
		"another site":       {func(b *Binding) { b.Host = "other.atlassian.net" }, false},
		"another cloud":      {func(b *Binding) { b.CloudID = "other" }, false},
		"without a project":  {func(b *Binding) { b.Scopes, b.Containers = nil, nil }, false},
		"a project replaced": {func(b *Binding) { b.Containers = map[string]string{"PAY": "11"} }, false},
		"waiting for review": {func(b *Binding) { b.Pending = true }, false},
		"disconnected":       {func(b *Binding) { b.ID = "gone" }, false},
	} {
		t.Run(name, func(t *testing.T) {
			now := account
			test.change(&now)
			for _, id := range []string{"a", "a.10.7.7"} {
				if got := Same([]Binding{other, account}, []Binding{now, other}, id); got != test.want {
					t.Fatal(id, got)
				}
			}
		})
	}
	if Same([]Binding{account}, []Binding{account}, "unknown") || Same(nil, nil, "") {
		t.Fatal("nobody is the same as nobody")
	}
}

func TestOnlyASignInRunsOut(t *testing.T) {
	soon, later := time.Now().Add(30*time.Second), time.Now().Add(time.Hour)
	list := []Binding{
		{Account: Account{ID: "token", Provider: "jira", Method: "token"}},
		{Account: Account{ID: "github", Provider: "github", Method: "signin"}},
		{Account: Account{ID: "fresh", Provider: "jira", Method: "signin"}, ExpiresAt: later},
		{Account: Account{ID: "old", Provider: "jira", Method: "signin"}, ExpiresAt: soon},
		{Account: Account{ID: "review", Provider: "jira", Method: "token", Pending: true}},
	}
	for id, want := range map[string]bool{"token": true, "github.1.2.3": true, "fresh.1.2.3": true, "old": false, "old.1.2.3": false, "review": false, "unknown.1.2.3": false, "": false} {
		if got := Fresh(list, id); got != want {
			t.Error(id, got)
		}
	}
}
