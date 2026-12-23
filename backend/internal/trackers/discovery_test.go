package trackers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestBrowserJiraRegisteredRedirect(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	grant, err := awaitCode(ctx, "jira", false, func(ctx context.Context, address string) error {
		u, e := url.Parse(address)
		if e != nil || u.Scheme != "https" || u.Host != "auth.atlassian.com" || u.Path != "/authorize" {
			t.Fatal("untrusted destination")
		}
		q := u.Query()
		if q.Get("client_id") != "VwUkEH4IseGXAbDYUgTCEtW5t8qEhYJd" || q.Get("scope") != jiraScopes ||
			q.Get("redirect_uri") != "http://localhost:47465/callback" || q.Get("prompt") != "consent" ||
			q.Get("response_type") != "code" || q.Get("audience") != "api.atlassian.com" || len(q) != 7 {
			t.Fatal("invalid Jira public authorization request")
		}
		sendLoopback(t, ctx, q.Get("redirect_uri"), q.Get("state"), "code=private", 200)
		return nil
	})
	if err == busy {
		t.Skip("registered Jira callback port unavailable")
	}
	if err != nil || grant.Code != "private" || !validGrant("jira", grant) || grant.Verifier != "" {
		t.Fatal("unexpected Jira exchange", err)
	}
}

const testSites = `[
	{"id":"not-jira","url":"https://other.atlassian.net","scopes":["read:confluence-content.all"]},
	{"id":"bad","url":"https://demo.atlassian.net.attacker.invalid","scopes":["read:jira-work"]},
	{"id":"../escape","url":"https://demo.atlassian.net","scopes":["read:jira-work"]},
	{"id":"first","url":"https://one.atlassian.net","scopes":["read:jira-work","write:jira-work"]},
	{"id":"second","url":"https://two.atlassian.net/","scopes":["read:jira-work"]}
]`

func TestJiraMultiSiteSelectionAndRevocation(t *testing.T) {
	scenario := ""
	rt := transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme != "https" {
			t.Fatal("unexpected protocol")
		}
		if r.URL.Host == "gaterook.com" {
			var body map[string]string
			if r.Method != "POST" || r.URL.RequestURI() != "/api/v1/oauth/atlassian/token" ||
				json.NewDecoder(r.Body).Decode(&body) != nil || len(body) != 3 ||
				body["grantType"] != "authorization_code" || body["redirectUri"] != jiraRedirect || body["code"] != "fictional-code" {
				t.Fatal("bad Jira authorization exchange")
			}
			return brokerResponse(`{"accessToken":"fictional-access","tokenType":"Bearer","refreshToken":"fictional-refresh","expiresIn":3600}`)
		}
		if r.URL.Host != "api.atlassian.com" || r.Header.Get("Authorization") != "Bearer fictional-access" || r.Method != "GET" {
			t.Fatal("access token went to wrong host, or write escaped a read-only site")
		}
		switch r.URL.Path {
		case resourcesPath:
			switch scenario {
			case "revoked":
				return ok("[]")
			case "cloud-moved":
				return ok(strings.Replace(testSites, "second", "another", 1))
			case "host-moved":
				return ok(strings.Replace(testSites, "two.atlassian.net", "other.atlassian.net", 1))
			}
			return ok(testSites)
		case "/ex/jira/first/rest/api/3/myself", "/ex/jira/second/rest/api/3/myself":
			return ok(`{"accountId":"owner:42","displayName":"Demo","emailAddress":"demo@example.org"}`)
		case "/ex/jira/first/rest/api/3/project/search":
			return ok(`{"startAt":0,"total":1,"isLast":true,"values":[{"id":"7","key":"OPS","name":"Operations"}]}`)
		case "/ex/jira/second/rest/api/3/project/search":
			switch r.URL.Query().Get("startAt") {
			case "0":
				return ok(`{"startAt":0,"total":2,"isLast":false,"values":[{"id":"14","key":"APP","name":"Application"}]}`)
			case "1":
				return ok(`{"startAt":1,"total":2,"isLast":true,"values":[{"id":"16","key":"DBG","name":"Diagnostics"}]}`)
			}
		case "/ex/jira/second/rest/api/3/project/APP":
			return ok(`{"id":"14","key":"APP","name":"Application"}`)
		}
		t.Fatal("unexpected Jira request")
		return nil, nil
	})
	token, err := exchange(t.Context(), "jira", grantRequest{GrantType: "authorization_code", Code: "fictional-code", RedirectURI: jiraRedirect}, rt)
	if err != nil {
		t.Fatal("Jira exchange rejected", err)
	}
	choices, err := discover(t.Context(), rt, token)
	if err != nil || len(choices) != 2 {
		t.Fatal("expected two Jira sites", err)
	}
	list, err := MergePending(nil, choices, "")
	if err != nil || list[1].Host != "two.atlassian.net" || !list[1].Pending ||
		!slices.Equal(list[1].Scopes, []string{"APP", "DBG"}) || list[1].ScopeNames["APP"] != "Application" {
		t.Fatal("wrong account choices", err)
	}
	view, _ := execute(t, rt, list, "integration.status", args{})
	raw, _ := json.Marshal(view.View)
	for _, secret := range []string{"fictional", "owner:42", "RefreshToken", "Token", "CloudID", "second", "https://", "demo@example.org"} {
		if strings.Contains(string(raw), secret) {
			t.Fatal("private token or identity in review")
		}
	}
	id := list[1].ID
	cancelled, err := execute(t, rt, list, "integration.disconnect", args{"id": id})
	if err != nil || len(cancelled.Bindings) != 0 {
		t.Fatal("other copies of the same unapproved credential remained")
	}
	grant, err := execute(t, rt, list, "integration.result", args{"id": id, "scopes": []string{"APP"}})
	if err != nil || len(grant.Bindings) != 1 || grant.Bindings[0].Pending || grant.Bindings[0].CloudID != "second" ||
		len(grant.Bindings[0].ScopeNames) != 1 || grant.Bindings[0].Containers["APP"] != "14" {
		t.Fatal("did not restrict to selected site and scopes", err)
	}
	if person := Owner(grant.Bindings); person == nil || *person != (Person{"Demo", "two", "demo@example.org"}) {
		t.Fatal("wrong person", person)
	}
	c := client{ctx: t.Context(), transport: rt, Binding: grant.Bindings[0]}
	if err := c.verify(); err != nil || c.call("POST", "/rest/api/3/issue", nil, nil) != denied {
		t.Fatal("write permitted without current write grant")
	}
	for _, scenario = range []string{"revoked", "cloud-moved", "host-moved"} {
		if _, err := execute(t, rt, grant.Bindings, "issue.list", args{"id": id}); err != denied {
			t.Fatal("invalid site authority retained", scenario)
		}
	}
	scenario = ""
	fresh := slices.Clone(choices)
	fresh[0].ID, fresh[1].ID = "proposal-a", "proposal-b"
	reconnected, err := MergePending(grant.Bindings, fresh, id)
	if err != nil || len(reconnected) != 2 || reconnected[0].Pending || reconnected[1].Host != "two.atlassian.net" || reconnected[1].Replaces != id {
		t.Fatal("reconnection offered a different site")
	}
	added, err := MergePending(grant.Bindings, fresh, "")
	if err != nil || len(added) != 3 || added[1].Replaces != "" || added[2].Replaces != id {
		t.Fatal("another site cannot be added", err)
	}
	fresh[1].CloudID = "changed"
	if _, err := MergePending(grant.Bindings, fresh, id); err != otherAccount {
		t.Fatal("new cloud identity accepted")
	}
	fresh[1].CloudID = "second"
	fresh[0].Principal, fresh[1].Principal = "another", "another"
	if _, err := MergePending(grant.Bindings, fresh, id); err != otherAccount {
		t.Fatal("new principal accepted")
	}
	if _, err := MergePending(grant.Bindings, fresh, "none"); err != denied {
		t.Fatal("renewed an account that is not connected")
	}
}

func jiraRotationBinding() Binding {
	return Binding{
		Account:   Account{ID: "verified", Provider: "jira", Method: "signin", Host: "one.atlassian.net", Account: "Demo", Checked: time.Now().UTC(), Scopes: []string{"APP"}},
		Principal: "owner:42", CloudID: "first", Token: "old-access", RefreshToken: "old-refresh",
		ExpiresAt: time.Now().UTC().Add(-time.Minute), Containers: map[string]string{"APP": "14"},
	}
}

func TestRefreshRotatesOnlyVerifiedActiveJira(t *testing.T) {
	for _, scenario := range []string{"success", "rejected", "timeout", "unchanged", "wrong-principal", "scope-changed", "revoked", "cancelled", "rate-limited"} {
		t.Run(scenario, func(t *testing.T) {
			list := []Binding{jiraRotationBinding()}
			post := 0
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			rt := transport(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host == "gaterook.com" {
					post++
					var body map[string]string
					if r.Method != "POST" || r.URL.RequestURI() != "/api/v1/oauth/atlassian/token" ||
						json.NewDecoder(r.Body).Decode(&body) != nil || len(body) != 2 || body["grantType"] != "refresh_token" || body["refreshToken"] != "old-refresh" {
						t.Fatal("unexpected rotation request")
					}
					switch scenario {
					case "rejected":
						return &http.Response{StatusCode: 400, Body: http.NoBody}, nil
					case "timeout":
						return nil, context.DeadlineExceeded
					case "unchanged":
						return brokerResponse(`{"accessToken":"next-access","tokenType":"Bearer","refreshToken":"old-refresh","expiresIn":3600}`)
					case "cancelled":
						cancel()
					case "rate-limited":
						return &http.Response{StatusCode: 429, Body: http.NoBody, Header: http.Header{"Retry-After": {"60"}}}, nil
					}
					return brokerResponse(`{"accessToken":"next-access","tokenType":"Bearer","refreshToken":"next-refresh","expiresIn":3600}`)
				}
				if r.URL.Host != "api.atlassian.com" || r.Method != "GET" || r.Header.Get("Authorization") != "Bearer next-access" {
					t.Fatal("unsafe rotation verification")
				}
				switch r.URL.Path {
				case resourcesPath:
					if scenario == "revoked" {
						return ok("[]")
					}
					return ok(testSites)
				case "/ex/jira/first/rest/api/3/myself":
					if scenario == "wrong-principal" {
						return ok(`{"accountId":"other","displayName":"Demo"}`)
					}
					return ok(`{"accountId":"owner:42","displayName":"Demo"}`)
				case "/ex/jira/first/rest/api/3/project/APP":
					if scenario == "scope-changed" {
						return ok(`{"id":"15","key":"APP"}`)
					}
					return ok(`{"id":"14","key":"APP"}`)
				}
				t.Fatal("unexpected rotation destination")
				return nil, nil
			})
			changed, err := refresh(ctx, list, "verified.14.20.32", rt, nil)
			if post != 1 {
				t.Fatal("rotation not single-use")
			}
			if scenario == "rate-limited" {
				if changed || err != rateLimited || list[0].RefreshToken != "old-refresh" {
					t.Fatal("pre-exchange rate limit discarded valid refresh")
				}
				return
			}
			if !changed {
				t.Fatal("rotation outcome not persisted")
			}
			if scenario == "success" {
				if err != nil || list[0].RefreshToken != "next-refresh" || list[0].Token != "next-access" ||
					list[0].Pending || time.Until(list[0].ExpiresAt) < 50*time.Minute {
					t.Fatal("rotation not verified", err)
				}
				if changed, err := refresh(ctx, list, "verified", rt, nil); changed || err != nil || post != 1 {
					t.Fatal("fresh credential rotated again")
				}
			} else if err == nil || list[0].Token != "" || list[0].RefreshToken != "" || list[0].Principal != "owner:42" {
				t.Fatal("unverified credential reused")
			} else if _, err := refresh(t.Context(), list, "verified", rt, nil); err == nil || post != 1 {
				t.Fatal("attempted to replay a retired refresh token")
			}
		})
	}
}

func TestPendingLimitsAndInvalidRecipients(t *testing.T) {
	never := transport(func(*http.Request) (*http.Response, error) {
		t.Fatal("unauthorized credential use")
		return nil, nil
	})
	b := jiraRotationBinding()
	list := []Binding{b}
	if changed, err := refresh(t.Context(), list, "verified.19.2.3", never, nil); changed || err != denied {
		t.Fatal("refresh on unapproved project")
	}
	b.Pending = true
	b.ExpiresAt = time.Now().Add(time.Hour)
	b.Checked = time.Now().Add(-6 * time.Minute)
	if _, err := MergePending(nil, []Binding{b}, ""); err != expired {
		t.Fatal("stale proposal accepted")
	}
	b.Checked = time.Now()
	if changed, err := refresh(t.Context(), []Binding{b}, b.ID, never, nil); changed || err != nil {
		t.Fatal("pending token may not rotate")
	}
	for i := range 21 {
		s := fmt.Sprintf("KEY%d", i)
		b.Scopes = append(b.Scopes, s)
		b.Containers[s] = fmt.Sprint(i + 100)
	}
	if _, err := execute(t, never, []Binding{b}, "integration.result", args{"id": b.ID, "scopes": b.Scopes}); err != invalid {
		t.Fatal("too many scopes approved")
	}
	for _, tamper := range []func(*Binding){
		func(b *Binding) { b.Host = "example.invalid" },
		func(b *Binding) { b.CloudID = "../escape" },
		func(b *Binding) { b.Method = "token" },
		func(b *Binding) { b.Imported = true },
		func(b *Binding) { b.Email = "example@example.org" },
		func(b *Binding) { b.Token += "\n" },
	} {
		bad := jiraRotationBinding()
		bad.ExpiresAt = time.Now().Add(time.Hour)
		tamper(&bad)
		if _, err := execute(t, never, []Binding{bad}, "issue.list", args{"id": bad.ID}); err == nil {
			t.Fatal("invalid recipient accepted")
		}
	}
}
