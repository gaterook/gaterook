package trackers

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func ok(body string) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func execute(t *testing.T, rt transport, bindings []Binding, method string, in any) (Result, error) {
	t.Helper()
	data, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	return (&client{ctx: t.Context(), transport: rt}).execute(method, data, bindings)
}

type args map[string]any

func TestBindingReviewReplacementAndRevocation(t *testing.T) {
	principal := "42"
	rt := func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme != "https" || r.URL.Host != "api.github.com" || r.Header.Get("Authorization") != "Bearer sandbox-token" {
			t.Fatal("unexpected target or credentials")
		}
		switch r.URL.Path {
		case "/user":
			return ok(`{"login":"demo","id":` + principal + `}`)
		case "/repos/example/app":
			return ok(`{"id":3,"full_name":"Example/App"}`)
		case "/repos/example/app/issues":
			return ok(`[{"id":45,"number":7,"title":"Issue","updated_at":"a","labels":[{"id":42,"name":"bug"}]},{"id":46,"number":8,"pull_request":{}}]`)
		}
		t.Fatalf("unexpected request %s", r.URL.Path)
		return nil, nil
	}
	payload := args{"provider": "github", "host": "github.com", "scope": "Example/App", "token": "sandbox-token"}
	setup, e := execute(t, rt, nil, "integration.begin", payload)
	if e != nil {
		t.Fatal(e)
	}
	data, _ := json.Marshal(setup.View)
	if strings.Contains(string(data), "sandbox-token") || strings.Contains(string(data), "Principal") {
		t.Fatal("private binding leaked")
	}
	pending := setup.Bindings
	id := pending[0].ID
	if _, e = execute(t, rt, pending, "issue.list", args{"id": id}); e != denied {
		t.Fatal("unconfirmed binding was allowed")
	}
	if _, e = execute(t, rt, pending, "integration.result", args{"id": id, "scopes": []string{"example/other"}}); e != denied {
		t.Fatal("scope escalation allowed")
	}
	accept := args{"id": id, "scopes": []string{"example/app"}}
	fresh, e := execute(t, rt, pending, "integration.result", accept)
	if e != nil {
		t.Fatal(e)
	}
	serialized, _ := json.Marshal(fresh.Bindings)
	var stored []Binding
	if json.Unmarshal(serialized, &stored) != nil || stored[0].Token != "sandbox-token" || stored[0].Account.Account != "demo" {
		t.Fatal("binding did not round-trip")
	}
	page, e := execute(t, rt, stored, "issue.list", args{"id": id})
	if e != nil {
		t.Fatal(e)
	}
	results := page.View.(Page)
	if len(results.Issues) != 1 || results.Issues[0].ID != id+".3.45.7" || results.Issues[0].Labels[0] != "bug" {
		t.Fatal("wrong issue or PR exposed")
	}
	principal = "99"
	if _, e = execute(t, rt, stored, "issue.list", args{"id": id}); e != denied {
		t.Fatal("switched identity allowed")
	}
	payload["id"] = id
	if _, e = execute(t, rt, stored, "integration.begin", payload); e != otherAccount {
		t.Fatal("different identity replaced active binding")
	}
	pending[0].Checked = time.Now().Add(-10 * time.Minute)
	if _, e = execute(t, rt, pending, "integration.result", accept); e == nil || e.Error() != "EXPIRED" {
		t.Fatal("accepted expired review")
	}
	revoked, e := execute(t, rt, stored, "integration.disconnect", args{"id": id})
	if e != nil || len(revoked.Bindings) != 0 {
		t.Fatal("disconnect failed")
	}
	if _, e = execute(t, rt, revoked.Bindings, "issue.get", args{"id": id + ".3.45.7"}); e != denied {
		t.Fatal("revoked binding reused")
	}
}

func TestRejectUntrustedTargets(t *testing.T) {
	rt := func(r *http.Request) (*http.Response, error) {
		t.Fatal("contacted untrusted endpoint")
		return nil, nil
	}
	for _, p := range []args{
		{"provider": "github", "host": "github.com@invalid.test", "scope": "example/app", "token": "sandbox"},
		{"provider": "github", "host": "github.com", "scope": "example/..", "token": "sandbox"},
		{"provider": "jira", "host": "a.atlassian.net.invalid.test", "scope": "KEY", "token": "sandbox", "email": "test@example.org"},
		{"provider": "jira", "host": "example.atlassian.net", "scope": "KEY OR 1=1", "token": "sandbox", "email": "test@example.org"},
	} {
		if _, err := execute(t, rt, nil, "integration.begin", p); err != invalid {
			t.Fatal("unexpected input accepted")
		}
	}
	n := 0
	redirect := func(r *http.Request) (*http.Response, error) {
		n++
		return &http.Response{StatusCode: 302, Header: http.Header{"Location": {"https://invalid.example/"}}, Body: http.NoBody}, nil
	}
	if _, e := execute(t, redirect, nil, "integration.begin", args{"provider": "github", "host": "github.com", "scope": "example/app", "token": "sandbox"}); e != denied || n != 1 {
		t.Fatal("redirect followed")
	}
}

func TestRejectTamperStatusAndForeignComment(t *testing.T) {
	bindings := []Binding{{Account: Account{ID: "b", Host: "github.com", Provider: "github", Scopes: []string{"example/app"}}, Principal: "42", Token: "sandbox", Containers: map[string]string{"example/app": "3"}}}
	var calls []string
	rt := func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" {
			calls = append(calls, r.Method+" "+r.URL.Path)
			return ok("{}")
		}
		switch r.URL.Path {
		case "/user":
			return ok(`{"id":42,"login":"demo"}`)
		case "/repos/example/app":
			return ok(`{"id":3,"full_name":"example/app"}`)
		case "/repos/example/app/issues/7":
			return ok(`{"id":45,"number":7,"updated_at":"r","title":"Issue","body":"body","state":"open"}`)
		case "/repos/example/app/issues/7/comments":
			body := "second"
			if len(calls) > 0 {
				body = "x"
			}
			return ok(`[{"id":5,"body":"first","updated_at":"v","user":{"id":47,"login":"other"}},{"id":6,"body":"` + body + `","updated_at":"v","user":{"id":42,"login":"demo"}}]`)
		}
		t.Fatalf("unexpected request %s", r.URL.Path)
		return nil, nil
	}
	for _, tc := range []struct {
		method string
		in     args
		want   error
	}{
		{"issue.get", args{"id": "b.4.45.7"}, denied},
		{"issue.get", args{"id": "b.3.46.7"}, denied},
		{"issue.transition", args{"id": "b.3.45.7", "revision": "r", "status": "merged"}, denied},
		{"issue.edit", args{"id": "b.3.45.7", "revision": "old", "title": "new"}, stale},
		{"comment.edit", args{"id": "b.3.45.7", "revision": "r", "comment": "5", "commentRevision": "v", "body": "x"}, denied},
		{"comment.edit", args{"id": "b.3.45.7", "revision": "r", "comment": "6", "commentRevision": "old", "body": "x"}, stale},
	} {
		if _, e := execute(t, rt, bindings, tc.method, tc.in); e != tc.want {
			t.Fatalf("%s: got %v want %v", tc.method, e, tc.want)
		}
	}
	if len(calls) > 0 {
		t.Fatal("unauthorized write attempted")
	}
	_, e := execute(t, rt, bindings, "comment.edit", args{"id": "b.3.45.7", "revision": "r", "comment": "6", "commentRevision": "v", "body": "x"})
	if e != nil || len(calls) != 1 || calls[0] != "PATCH /repos/example/app/issues/comments/6" {
		t.Fatalf("failed user comment edit %v %v", calls, e)
	}
}

func TestJiraScopeAndCreate(t *testing.T) {
	var creates int
	rt := func(r *http.Request) (*http.Response, error) {
		email, token, okAuth := r.BasicAuth()
		if !okAuth || email != "test@example.org" || token != "sandbox" || r.URL.Host != "example.atlassian.net" {
			t.Fatal("incorrect auth")
		}
		switch r.URL.Path {
		case "/rest/api/3/myself":
			return ok(`{"accountId":"self","displayName":"Demo"}`)
		case "/rest/api/3/project/APP", "/rest/api/3/project/12":
			return ok(`{"id":"12","key":"APP","name":"Application","issueTypes":[{"id":"5","name":"Task"}]}`)
		case "/rest/api/3/issue/67":
			if !strings.Contains(r.URL.Query().Get("expand"), "names,schema") {
				t.Fatal("missing site schema")
			}
			return ok(`{"id":"67","key":"APP-5","names":{"customfield_43":"Story Points","customfield_45":"Story Points"},"schema":{"customfield_42":{"custom":"x:gh-sprint"},"customfield_43":{"type":"number"},"customfield_45":{"type":"string"}},"fields":{"project":{"id":"12","key":"APP","name":"Application"},"updated":"today","customfield_42":[{"id":1,"state":"active","name":"A"}],"customfield_43":3.5,"customfield_45":"untrusted","duedate":"2026-10-21","components":[{"name":"Web"}],"fixVersions":[{"name":"1.1"}]}}`)
		case "/rest/api/3/issue/67/transitions":
			return ok(`{"transitions":[{"id":"11","to":{"name":"Backlog","statusCategory":{"key":"new"}}},{"id":"21","to":{"name":"In review","statusCategory":{"key":"indeterminate"}}},{"id":"31","to":{"name":"Released","statusCategory":{"key":"done"}}},{"id":"41","to":{"name":"Parked"}},{"id":"x","to":{"name":"Done","statusCategory":{"key":"done"}}}]}`)
		case "/rest/api/3/issue/67/comment":
			return ok("{}")
		case "/rest/api/3/field":
			return ok(`[{"id":"customfield_42","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]`)
		case "/rest/api/3/search/jql":
			if r.URL.Query().Get("jql") != "project = 12 ORDER BY updated DESC" {
				t.Fatal("search escaped project")
			}
			if fields := strings.Split(r.URL.Query().Get("fields"), ","); !slices.Contains(fields, "labels") || !slices.Contains(fields, "components") {
				t.Fatal("task sources cannot filter by label or component")
			}
			return ok(`{"issues":[{"id":"67","key":"APP-5","fields":{"project":{"id":"12","key":"APP"},"updated":"today","customfield_42":[{"id":1,"state":"active","name":"A"}],"summary":"Demo","status":{"name":"Open"},"labels":["web"],"components":[{"id":"21","name":"Web"}],"assignee":{"accountId":"self","displayName":"Demo"}}}]}`)
		case "/rest/api/3/priority", "/rest/api/3/user/assignable/search":
			return ok("[]")
		case "/rest/api/3/issue":
			creates++
			var payload struct {
				Fields struct {
					Project, IssueType Option
					Description        adf
				}
			}
			if json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Fields.Description.plain() != "first\nsecond" || payload.Fields.Project.ID != "12" || payload.Fields.IssueType.ID != "5" {
				t.Fatal("incorrect Jira body")
			}
			return ok(`{"id":"82","key":"APP-6"}`)
		}
		return nil, fmt.Errorf("unexpected call")
	}
	stored := []Binding{{Account: Account{ID: "j", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"APP"}}, Principal: "self", Email: "test@example.org", Token: "sandbox", Containers: map[string]string{"APP": "12"}}}
	result, e := execute(t, rt, stored, "issue.list", args{"id": "j"})
	if e != nil {
		t.Fatal(e)
	}
	i := result.View.(Page).Issues[0]
	if i.Assignees[0] != "You" || i.Sprints[0].Name != "A" || !slices.Equal(i.Components, []string{"Web"}) || !slices.Equal(i.Labels, []string{"web"}) {
		t.Fatal("missing sprint, identity, label or component")
	}
	detail, e := execute(t, rt, stored, "issue.get", args{"id": "j.12.67.67"})
	if e != nil {
		t.Fatal(e)
	}
	issue := detail.View.(Issue)
	if issue.Project != "Application" || issue.Due != "2026-10-21" || issue.Points != "3.5" || issue.Components[0] != "Web" || issue.FixVersions[0] != "1.1" || issue.Sprints[0].Name != "A" {
		t.Fatal("incorrect ticket properties")
	}
	if said, _ := json.Marshal(issue.Transitions); string(said) != `[{"id":"11","name":"Backlog","phase":"todo"},{"id":"21","name":"In review","phase":"active"},{"id":"31","name":"Released","phase":"done"},{"id":"41","name":"Parked","phase":"todo"}]` {
		t.Fatal("a status without its phase", string(said))
	}
	stored[0].ScopeNames = map[string]string{"OLD": "No longer authorized"}
	accepted, e := execute(t, rt, stored, "integration.result", args{"id": "j", "scopes": []string{"APP"}})
	if e != nil || len(accepted.Bindings[0].ScopeNames) != 1 || accepted.Bindings[0].ScopeNames["APP"] != "Application" {
		t.Fatal("scope labels must be refreshed from verified scopes only")
	}
	payload := args{"id": "j", "scope": "APP", "type": "11", "title": "Test", "description": "first\nsecond"}
	if _, e = execute(t, rt, stored, "issue.create", payload); e != invalid {
		t.Fatal("unsupported type accepted")
	}
	payload["type"] = "5"
	created, e := execute(t, rt, stored, "issue.create", payload)
	if e != nil || creates != 1 || created.View.(Issue).ID != "j.12.82.82" {
		t.Fatalf("create failed %v", e)
	}
}

func TestStrictRequestAndUnknownOutcome(t *testing.T) {
	for _, raw := range []string{
		`{"id":"a","body":"x"}`,
		`{"id":"a","Id":"b"}`,
		`{"id":"a"}{}`,
	} {
		if _, e := decodeChange("issue.get", json.RawMessage(raw)); e != invalid {
			t.Fatal("ambiguous issue read")
		}
	}
	previous := Issue{ID: "a", Status: "Open", Transitions: []Transition{{Option{"closed", "Closed"}, "done"}}, Comments: []Comment{{ID: "1", Own: true, Body: "x"}}}
	if confirmed("issue.transition", change{Status: "closed"}, previous, previous) || confirmed("comment.create", change{Body: "x"}, previous, previous) {
		t.Fatal("unconfirmed dispatch accepted")
	}
}
