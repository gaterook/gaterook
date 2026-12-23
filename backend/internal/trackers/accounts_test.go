package trackers

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
)

// gitHubPeople answers for two people. Both can open the shared repository.
func gitHubPeople(t *testing.T) transport {
	repositories := map[string]int{"shared/app": 1, "one/app": 2, "two/app": 3}
	return func(r *http.Request) (*http.Response, error) {
		person := map[string]int{"Bearer token-one": 1, "Bearer new-token-one": 1, "Bearer token-two": 2}[r.Header.Get("Authorization")]
		if person == 0 || r.URL.Host != "api.github.com" {
			t.Fatal("unexpected target or credentials")
		}
		if r.URL.Path == "/user" {
			return ok(fmt.Sprintf(`{"login":"person-%d","id":%d}`, person, person))
		}
		scope := strings.TrimPrefix(r.URL.Path, "/repos/")
		return ok(fmt.Sprintf(`{"id":%d,"full_name":"%s"}`, repositories[scope], scope))
	}
}

func TestAccountsOfOneSystemStandSideBySide(t *testing.T) {
	rt := gitHubPeople(t)
	begin := func(list []Binding, token, scope, id string) ([]Binding, error) {
		setup, err := execute(t, rt, list, "integration.begin", args{"provider": "github", "host": "github.com", "scope": scope, "token": token, "id": id})
		return setup.Bindings, err
	}
	confirm := func(list []Binding, scopes ...string) ([]Binding, error) {
		at := slices.IndexFunc(list, func(b Binding) bool { return b.Pending })
		grant, err := execute(t, rt, list, "integration.result", args{"id": list[at].ID, "scopes": scopes})
		return grant.Bindings, err
	}
	must := func(list []Binding, err error) []Binding {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return list
	}
	names := func(list []Binding) (names []string) {
		for _, b := range list {
			names = append(names, b.Account.Account+" "+b.Token+" "+strings.Join(b.Scopes, " "))
		}
		return names
	}

	list := must(confirm(must(begin(nil, "token-one", "shared/app, one/app", "")), "shared/app", "one/app"))
	first := list[0].ID
	pending := must(begin(list, "token-two", "shared/app, two/app", ""))
	if len(pending) != 2 || pending[1].Replaces != "" {
		t.Fatal("another person takes the place of the first", pending)
	}
	// A repository belongs to one account. Its tasks would be in the lists twice.
	if _, err := confirm(pending, "shared/app", "two/app"); err != inUse {
		t.Fatal("two accounts act on one repository", err)
	}
	list = must(confirm(pending, "two/app"))
	if want := []string{"person-1 token-one shared/app one/app", "person-2 token-two two/app"}; !slices.Equal(names(list), want) {
		t.Fatal("wrong accounts", names(list))
	}
	second := list[1].ID

	if _, err := begin(list, "token-two", "two/app", first); err != otherAccount {
		t.Fatal("a token of somebody else replaces the first", err)
	}
	// Adding an account that is connected already renews it, and its tasks stay linked.
	for _, id := range []string{first, ""} {
		pending = must(begin(list, "new-token-one", "one/app", id))
		if pending[2].Replaces != first {
			t.Fatal("the review does not say what it replaces")
		}
		renewed := must(confirm(pending, "one/app"))
		if want := []string{"person-1 new-token-one one/app", "person-2 token-two two/app"}; !slices.Equal(names(renewed), want) ||
			renewed[0].ID != first || renewed[1].ID != second || renewed[0].Replaces != "" {
			t.Fatal("wrong replacement", names(renewed))
		}
	}

	// A disconnect ends one account together with its unconfirmed token.
	left := must(func() ([]Binding, error) {
		result, err := execute(t, rt, pending, "integration.disconnect", args{"id": first})
		return result.Bindings, err
	}())
	if want := []string{"person-2 token-two two/app"}; !slices.Equal(names(left), want) || left[0].ID != second {
		t.Fatal("wrong account left", names(left))
	}
}

func TestANewTokenTakesOverAnImportedAccount(t *testing.T) {
	site := siteWith(t, "APP", "WEB")
	old := connectedToken(site, "APP")
	old.Imported, old.Method, old.Token = true, "", "imported"
	setup, err := execute(t, site.RoundTrip, []Binding{old}, "integration.begin", jiraToken)
	if err != nil || setup.Bindings[1].Replaces != old.ID {
		t.Fatal("the import is not recognized", err)
	}
	result, err := execute(t, site.RoundTrip, setup.Bindings, "integration.result", args{"id": setup.Bindings[1].ID, "scopes": []string{"APP", "WEB"}})
	if err != nil || len(result.Bindings) != 1 {
		t.Fatal("the account is there twice", err)
	}
	if b := result.Bindings[0]; b.ID != old.ID || b.Imported || b.Token != "sandbox-token" || !slices.Equal(b.Scopes, []string{"APP", "WEB"}) {
		t.Fatal("wrong account", b.Account)
	}
}
