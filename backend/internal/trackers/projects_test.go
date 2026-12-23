package trackers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// jiraProjects answers like a Jira site with projects and accepts one account.
type jiraProjects struct {
	t        *testing.T
	keys     []string // in the order of the site, the ID is the place and 100
	person   string
	hidden   string // is in the list, but does not open
	requests []string
	answer   func(*http.Request) *http.Response
}

func (s *jiraProjects) id(key string) int { return slices.Index(s.keys, key) + 100 }

func (s *jiraProjects) RoundTrip(r *http.Request) (*http.Response, error) {
	s.requests = append(s.requests, r.URL.Path)
	if email, token, _ := r.BasicAuth(); r.Method != "GET" || r.URL.Scheme != "https" || r.URL.Host != "example.atlassian.net" ||
		email != "demo@example.org" || token != "sandbox-token" {
		s.t.Fatal("unexpected target or credentials", r.Method, r.URL)
	}
	if s.answer != nil {
		if res := s.answer(r); res != nil {
			return res, nil
		}
	}
	project := func(key string) string {
		return fmt.Sprintf(`{"id":"%d","key":"%s","name":"%s team"}`, s.id(key), key, key)
	}
	if key, one := strings.CutPrefix(r.URL.Path, "/rest/api/3/project/"); one && key != "search" {
		if key == s.hidden || !slices.Contains(s.keys, key) {
			return refuse(http.StatusNotFound), nil
		}
		return ok(project(key))
	}
	switch r.URL.Path {
	case "/rest/api/3/myself":
		return ok(`{"accountId":"` + s.person + `","displayName":"Demo Person"}`)
	case "/rest/api/3/project/search":
		start, _ := strconv.Atoi(r.URL.Query().Get("startAt"))
		page := s.keys[min(start, len(s.keys)):min(start+100, len(s.keys))]
		rows := make([]string, len(page))
		for i, key := range page {
			rows[i] = project(key)
		}
		return ok(fmt.Sprintf(`{"startAt":%d,"total":%d,"isLast":%t,"values":[%s]}`, start, len(s.keys), start+len(page) == len(s.keys), strings.Join(rows, ",")))
	}
	s.t.Fatal("unexpected request", r.URL.Path)
	return nil, nil
}

func siteWith(t *testing.T, keys ...string) *jiraProjects {
	return &jiraProjects{t: t, keys: keys, person: "self"}
}

func manyKeys(n int) []string {
	keys := make([]string, n)
	for i := range keys {
		keys[i] = fmt.Sprintf("P%d", i+1)
	}
	return keys
}

var jiraToken = args{"provider": "jira", "host": "example.atlassian.net", "scope": "", "email": "demo@example.org", "token": "sandbox-token"}

func TestATokenOffersItsProjects(t *testing.T) {
	site := siteWith(t, manyKeys(120)...)
	setup, err := execute(t, site.RoundTrip, nil, "integration.begin", jiraToken)
	if err != nil || len(setup.Bindings) != 1 {
		t.Fatal(err)
	}
	pending := setup.Bindings[0]
	if !pending.Pending || pending.Truncated || !slices.Equal(pending.Scopes, site.keys) || pending.ScopeNames["P120"] != "P120 team" {
		t.Fatal("not every project is offered")
	}
	if len(site.requests) != 3 {
		t.Fatal("the list costs more than its pages", site.requests)
	}
	view, _ := json.Marshal(setup.View)
	for _, secret := range []string{"sandbox-token", "demo@example.org", "self", "Containers"} {
		if strings.Contains(string(view), secret) {
			t.Fatal("the window sees", secret)
		}
	}
	if _, err := execute(t, site.RoundTrip, setup.Bindings, "issue.list", args{"id": pending.ID}); err != denied {
		t.Fatal("tasks were read before the person confirmed", err)
	}
	fresh, err := execute(t, site.RoundTrip, setup.Bindings, "integration.result", args{"id": pending.ID, "scopes": []string{"P7", "P2"}})
	if err != nil || len(fresh.Bindings) != 1 {
		t.Fatal(err)
	}
	b := fresh.Bindings[0]
	if b.Pending || !slices.Equal(b.Scopes, []string{"P7", "P2"}) || len(b.Containers) != 2 || b.Containers["P7"] != "106" ||
		len(b.ScopeNames) != 2 || b.ScopeNames["P2"] != "P2 team" {
		t.Fatal("more than the selection was kept", b.Account)
	}
}

func TestATokenIsConnectedOnlyWithAProject(t *testing.T) {
	connected := jiraAccount()
	connected.Method = "signin"
	for name, tc := range map[string]struct {
		keys   []string
		person string
		live   []Binding
		scope  string
		id     string
		want   error
		reads  int
	}{
		"no project":                       {person: "self", want: denied, reads: 2},
		"another account":                  {keys: []string{"APP"}, person: "other", live: []Binding{connected}, reads: 2},
		"a replacement by somebody else":   {keys: []string{"APP"}, person: "other", live: []Binding{connected}, id: connected.ID, want: otherAccount, reads: 1},
		"a replacement of nothing":         {keys: []string{"APP"}, person: "self", live: []Binding{connected}, id: "none", want: denied, reads: 1},
		"a replacement of the same person": {keys: []string{"APP"}, person: "self", live: []Binding{connected}, id: connected.ID, reads: 2},
		"a typed project":                  {keys: []string{"APP"}, person: "self", scope: "APP", want: invalid},
		"the same person":                  {keys: []string{"APP"}, person: "self", live: []Binding{connected}, reads: 2},
	} {
		site := siteWith(t, tc.keys...)
		site.person = tc.person
		in := args{"scope": tc.scope, "id": tc.id}
		for key, value := range jiraToken {
			if key != "scope" {
				in[key] = value
			}
		}
		if _, err := execute(t, site.RoundTrip, tc.live, "integration.begin", in); err != tc.want || len(site.requests) != tc.reads {
			t.Fatal(name, err, site.requests)
		}
	}
	site := siteWith(t, "APP")
	for _, status := range []int{http.StatusUnauthorized, http.StatusOK} {
		// Jira refuses a wrong token at once, and one that has just expired with an empty list.
		site.answer = func(r *http.Request) *http.Response {
			if status == http.StatusOK && r.URL.Path == "/rest/api/3/myself" {
				return nil
			}
			return refuse(status, "X-Seraph-LoginReason", "AUTHENTICATED_FAILED")
		}
		if _, err := execute(t, site.RoundTrip, nil, "integration.begin", jiraToken); err == nil || err.Error() != "AUTH_REQUIRED" {
			t.Fatal("a refused token", status, err)
		}
	}
}

// connectedToken is a Jira account that a person has confirmed with two projects.
func connectedToken(site *jiraProjects, keys ...string) Binding {
	b := Binding{
		Account:   Account{ID: "j", Provider: "jira", Method: "token", Host: "example.atlassian.net", Scopes: keys, Checked: time.Now()},
		Principal: "self", Email: "demo@example.org", Token: "sandbox-token", Containers: map[string]string{},
	}
	for _, key := range keys {
		b.Containers[key] = strconv.Itoa(site.id(key))
	}
	return b
}

func TestAConnectedTokenListsItsProjects(t *testing.T) {
	site := siteWith(t, manyKeys(501)...)
	account := []Binding{connectedToken(site, "P3")}
	before, _ := json.Marshal(account)
	result, err := execute(t, site.RoundTrip, account, "integration.scopes", args{"id": "j"})
	if err != nil {
		t.Fatal(err)
	}
	list := result.View.(Choices)
	if len(list.Scopes) != maxChoices || !list.Truncated || list.ScopeNames["P500"] != "P500 team" {
		t.Fatal("wrong part of a long list", len(list.Scopes), list.Truncated)
	}
	if after, _ := json.Marshal(result.Bindings); string(after) != string(before) || Mutates("integration.scopes") {
		t.Fatal("a look at the projects changed the connection")
	}
	if view, _ := json.Marshal(list); strings.Contains(string(view), "sandbox-token") || strings.Contains(string(view), `"599"`) {
		t.Fatal("the window sees more than keys and names")
	}
	site.keys = nil
	if result, err = execute(t, site.RoundTrip, account, "integration.scopes", args{"id": "j"}); err != nil {
		t.Fatal(err)
	}
	if view, _ := json.Marshal(result.View); string(view) != `{"scopes":[]}` {
		t.Fatal("an empty list", string(view))
	}

	never := transport(func(*http.Request) (*http.Response, error) {
		t.Fatal("asked for the projects of a connection that cannot take others")
		return nil, nil
	})
	for name, change := range map[string]func(*Binding){
		"a pending account": func(b *Binding) { b.Pending = true },
		"a sign-in":         func(b *Binding) { b.Method = "signin" },
		"an import":         func(b *Binding) { b.Imported = true },
		"GitHub":            func(b *Binding) { b.Provider, b.Host, b.Email = "github", "github.com", "" },
		"another account":   func(b *Binding) { b.ID = "other" },
	} {
		b := connectedToken(site, "APP")
		change(&b)
		if _, err := execute(t, never, []Binding{b}, "integration.scopes", args{"id": "j"}); err != denied {
			t.Fatal(name, err)
		}
	}
	if _, err := execute(t, never, account, "integration.scopes", args{"id": "j", "scope": "P4"}); err != invalid {
		t.Fatal("a list with an unknown request", err)
	}
}

func TestAConnectedTokenTakesOtherProjects(t *testing.T) {
	site := siteWith(t, append([]string{"APP", "WEB", "OPS", "HID"}, manyKeys(20)...)...)
	site.hidden = "HID"
	account := []Binding{connectedToken(site, "APP", "WEB")}
	before, _ := json.Marshal(account)
	choose := func(list []Binding, keys ...string) (Binding, error) {
		t.Helper()
		result, err := execute(t, site.RoundTrip, list, "integration.result", args{"id": list[0].ID, "scopes": keys})
		if after, _ := json.Marshal(account); string(after) != string(before) {
			t.Fatal("an answer changed the stored connection", keys)
		}
		if err != nil {
			return Binding{}, err
		}
		if len(result.Bindings) != 1 {
			t.Fatal("wrong connections", len(result.Bindings))
		}
		return result.Bindings[0], nil
	}
	b, err := choose(account, "WEB", "OPS")
	if err != nil || b.ID != "j" || b.Pending || !slices.Equal(b.Scopes, []string{"WEB", "OPS"}) || len(b.Containers) != 2 ||
		b.Containers["WEB"] != "101" || b.Containers["OPS"] != "102" || b.ScopeNames["OPS"] != "OPS team" {
		t.Fatal("another project was not added", err, b.Account, b.Containers)
	}
	for name, tc := range map[string]struct {
		keys []string
		want error
	}{
		"a project that does not open": {[]string{"APP", "HID"}, denied},
		"a project that is not there":  {[]string{"APP", "NONE"}, denied},
		"another address":              {[]string{"APP", "OPS/../../myself"}, denied},
		"the same project twice":       {[]string{"OPS", "OPS"}, denied},
		"nothing":                      {[]string{}, invalid},
		"more than twenty":             {append([]string{"APP"}, manyKeys(20)...), invalid},
	} {
		if _, err := choose(account, tc.keys...); err != tc.want {
			t.Fatal(name, err)
		}
	}
	// Jira opens a renamed project under its old key too.
	site.answer = func(r *http.Request) *http.Response {
		if r.URL.Path != "/rest/api/3/project/OLD" {
			return nil
		}
		res, _ := ok(`{"id":"102","key":"OPS","name":"Operations"}`)
		return res
	}
	if _, err := choose(account, "OLD"); err != denied {
		t.Fatal("a project under a name that is not its own", err)
	}
	// Somebody has deleted a project and created another one with its key.
	site.answer = nil
	site.keys[0], site.keys[2] = site.keys[2], site.keys[0]
	if _, err := choose(account, "APP"); err != denied {
		t.Fatal("another project took the place of a connected one", err)
	}
	// A new token can also take a project that its cut list did not show.
	pending := connectedToken(site, "WEB")
	pending.ID, pending.Pending, pending.Truncated = "new", true, true
	if b, err = choose([]Binding{pending}, "WEB", "P20"); err != nil || b.Truncated || !slices.Equal(b.Scopes, []string{"WEB", "P20"}) {
		t.Fatal("a project beyond the list", err)
	}
	site.answer = func(r *http.Request) *http.Response {
		t.Fatal("asked for a project outside of a selection that cannot grow")
		return nil
	}
	for name, change := range map[string]func(*Binding){
		"a sign-in": func(b *Binding) {
			b.Method, b.Email, b.CloudID, b.RefreshToken, b.ExpiresAt = "signin", "", "cloud", "refresh-token", time.Now().Add(time.Hour)
		},
		"an import": func(b *Binding) { b.Imported, b.Method = true, "" },
		"GitHub":    func(b *Binding) { b.Provider, b.Host, b.Email = "github", "github.com", "" },
	} {
		fixed := connectedToken(site, "WEB")
		change(&fixed)
		if _, err := choose([]Binding{fixed}, "WEB", "OPS"); err != denied {
			t.Fatal(name, err)
		}
	}
}
