package trackers

import (
	"net/http"
	"slices"
	"strings"
	"testing"
)

// An address leads to a ticket only in a chosen project or repository. Only then a ticket system is asked, and what
// keeps it from answering is not taken for a missing ticket.
func TestATicketIsFoundByItsAddress(t *testing.T) {
	bindings := []Binding{
		{Account: Account{ID: "new", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"NEW"}, Pending: true}, Principal: "self", Containers: map[string]string{"NEW": "14"}},
		{Account: Account{ID: "j", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"APP", "OPS"}}, Principal: "self", Email: "demo@example.org", Token: "sandbox", Containers: map[string]string{"APP": "12", "OPS": "13"}},
		{Account: Account{ID: "j2", Host: "second.atlassian.net", Provider: "jira", Scopes: []string{"APP"}}, Principal: "self", Email: "demo@example.org", Token: "sandbox", Containers: map[string]string{"APP": "50"}},
		{Account: Account{ID: "g", Host: "github.com", Provider: "github", Scopes: []string{"acme/web"}}, Principal: "7", Token: "sandbox", Containers: map[string]string{"acme/web": "20"}},
	}
	issue := func(id, project string) string {
		return `{"id":"` + id + `","key":"NOW-` + id + `","fields":{"summary":"Fix it","project":` + project + `}}`
	}
	answers := map[string]string{
		"example.atlassian.net/rest/api/3/issue/APP-9":  issue("70", `{"id":"12","key":"APP"}`),
		"example.atlassian.net/rest/api/3/issue/APP-10": issue("71", `{"id":"13","key":"OPS"}`),
		"example.atlassian.net/rest/api/3/issue/APP-11": issue("72", `{"id":"99","key":"SEC"}`),
		"example.atlassian.net/rest/api/3/issue/OPS-1":  issue("73", `{"id":"98","key":"OPS"}`),
		"second.atlassian.net/rest/api/3/issue/APP-9":   issue("80", `{"id":"50","key":"APP"}`),
		"api.github.com/repos/acme/web/issues/7":        `{"id":300,"number":7,"title":"Fix it","state":"open","updated_at":"2026-01-01T00:00:00Z"}`,
		"api.github.com/repos/acme/web/issues/8":        `{"id":301,"number":8,"title":"Change it","state":"open","updated_at":"2026-01-01T00:00:00Z","pull_request":{}}`,
	}
	for _, c := range []struct {
		address, id string
		asked       bool
	}{
		{"https://example.atlassian.net/browse/APP-9", "j.12.70.70", true},
		{"https://Example.atlassian.net/jira/software/c/projects/APP/boards/3?selectedIssue=APP-9", "j.12.70.70", true},
		{"https://second.atlassian.net/browse/APP-9", "j2.50.80.80", true},
		{"https://example.atlassian.net/browse/APP-10", "j.13.71.71", true}, // It has moved to another chosen project.
		{"https://example.atlassian.net/browse/APP-11", "", true},           // This one has moved out of them.
		{"https://example.atlassian.net/browse/OPS-1", "", true},            // Another project has got the key.
		{"https://example.atlassian.net/browse/APP-404", "", true},
		{"https://github.com/acme/web/issues/7", "g.20.300.7", true},
		{"https://github.com/Acme/Web/issues/7/", "g.20.300.7", true},
		{"https://github.com/acme/web/issues/8", "", true}, // A pull request is no ticket.
		{"https://github.com/acme/web/issues/404", "", true},
		{"https://example.atlassian.net/browse/SEC-1", "", false},
		{"https://example.atlassian.net/browse/NEW-1", "", false},
		{"https://example.atlassian.net/wiki/APP-9", "", false},
		{"https://elsewhere.atlassian.net/browse/APP-9", "", false},
		{"http://example.atlassian.net/browse/APP-9", "", false},
		{"https://name:word@example.atlassian.net/browse/APP-9", "", false},
		{"https://github.com/acme/shop/issues/7", "", false},
		{"https://github.com/acme/web/pull/7", "", false},
		{"https://example.org/acme/web/issues/7", "", false},
		{"APP-9", "", false},
	} {
		var asked []string
		rt := func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/rest/api/3/myself":
				return ok(`{"accountId":"self","displayName":"Demo"}`)
			case "/user":
				return ok(`{"id":7,"login":"demo"}`)
			}
			asked = append(asked, r.URL.Host+r.URL.Path)
			if answer := answers[asked[len(asked)-1]]; answer != "" {
				return ok(answer)
			}
			return &http.Response{StatusCode: http.StatusNotFound, Header: http.Header{}, Body: http.NoBody}, nil
		}
		res, err := execute(t, rt, bindings, "issue.resolve", args{"url": c.address})
		found := res.View.(location)
		if err != nil || found.ID != c.id || (found.Title == "Fix it") != (c.id != "") || (found.Key == "") != (c.id == "") || (len(asked) == 1) != c.asked {
			t.Errorf("%s: %v %v, asked %v", c.address, found, err, asked)
		}
		account, _, _ := strings.Cut(c.id, ".")
		if got := AccountAt(c.address, bindings); (got != "") != c.asked || c.id != "" && got != account {
			t.Errorf("%s belongs to %q", c.address, got)
		}
	}

	for _, status := range []int{http.StatusUnauthorized, http.StatusTooManyRequests, http.StatusBadGateway} {
		rt := func(r *http.Request) (*http.Response, error) {
			if slices.Contains([]string{"/rest/api/3/myself", "/user"}, r.URL.Path) {
				return ok(`{"accountId":"self","displayName":"Demo","id":7,"login":"demo"}`)
			}
			return &http.Response{StatusCode: status, Header: http.Header{}, Body: http.NoBody}, nil
		}
		for _, address := range []string{"https://example.atlassian.net/browse/APP-9", "https://github.com/acme/web/issues/7"} {
			if res, err := execute(t, rt, bindings, "issue.resolve", args{"url": address}); err == nil {
				t.Errorf("status %d is no answer to %s: %v", status, address, res.View)
			}
		}
	}
}
