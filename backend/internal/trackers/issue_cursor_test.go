package trackers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestIssueListJiraContinuation(t *testing.T) {
	grant := Binding{
		Account:   Account{ID: "j", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"APP", "WEB"}, Checked: time.Now()},
		Principal: "self", Email: "test@example.org", Token: "sandbox", Containers: map[string]string{"APP": "12", "WEB": "13"},
	}
	allowed := true
	expiredToken := false
	searches := 0
	rt := func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/rest/api/3/myself":
			return ok(`{"accountId":"self","displayName":"Demo"}`)
		case "/rest/api/3/field":
			return ok("[]")
		case "/rest/api/3/project/APP":
			if !allowed {
				return ok(`{"id":"31","key":"APP"}`)
			}
			return ok(`{"id":"12","key":"APP"}`)
		case "/rest/api/3/project/WEB":
			return ok(`{"id":"13","key":"WEB"}`)
		case "/rest/api/3/search/jql":
			searches++
			params := r.URL.Query()
			token := params.Get("nextPageToken")
			if params.Get("jql") == "project = 13 ORDER BY updated DESC" {
				if token != "" {
					t.Fatal("token used outside its project")
				}
				return ok(`{"issues":[{"id":"2000","fields":{"project":{"id":"13","key":"WEB"},"updated":"today"}}]}`)
			}
			if params.Get("jql") != "project = 12 ORDER BY updated DESC" {
				t.Fatal("search escaped the selected projects")
			}
			page := 1
			if token != "" {
				if _, err := fmt.Sscanf(token, "provider-secret-%d", &page); err != nil {
					t.Fatal("unexpected token")
				}
			}
			if page == 11 {
				if expiredToken {
					return &http.Response{StatusCode: 400, Body: http.NoBody}, nil
				}
				return ok(`{"issues":[{"id":"1001","fields":{"project":{"id":"12","key":"APP"},"updated":"today"}}]}`)
			}
			var rows []string
			for i := range 100 {
				rows = append(rows, fmt.Sprintf(`{"id":"%d","fields":{"project":{"id":"12","key":"APP"},"updated":"today"}}`, (page-1)*100+i+1))
			}
			return ok(fmt.Sprintf(`{"issues":[%s],"nextPageToken":"provider-secret-%d"}`, strings.Join(rows, ","), page+1))
		}
		t.Fatal("unexpected request")
		return nil, nil
	}
	result, err := execute(t, rt, []Binding{grant}, "issue.list", args{"id": "j"})
	if err != nil {
		t.Fatal(err)
	}
	page := result.View.(Page)
	encoded, _ := json.Marshal(page)
	if page.Next == "" || len(page.Issues) != 1000 || page.Partial || strings.Contains(string(encoded), "provider-secret") || searches != 10 {
		t.Fatalf("bad first page, %d rows in %d searches", len(page.Issues), searches)
	}
	cursor := page.Next
	list := func(b Binding, handle string) (Result, error) {
		return execute(t, rt, []Binding{b}, "issue.list", args{"id": b.ID, "cursor": handle})
	}
	if _, err := list(grant, cursor+"x"); err != stale {
		t.Fatal("tampered handle accepted")
	}
	other := grant
	other.ID = "other"
	if _, err := list(other, cursor); err != stale {
		t.Fatal("handle accepted for another binding")
	}
	other = grant
	other.Checked = other.Checked.Add(time.Second)
	if _, err := list(other, cursor); err != stale {
		t.Fatal("handle accepted after reconfiguration")
	}
	other = grant
	other.Scopes = []string{"WEB"}
	if _, err := list(other, cursor); err != stale {
		t.Fatal("handle accepted with different scopes")
	}
	if _, err := execute(t, rt, nil, "issue.list", args{"id": "j", "cursor": cursor}); err != denied {
		t.Fatal("handle accepted after disconnect")
	}
	allowed = false
	if _, err := list(grant, cursor); err != denied || searches != 10 {
		t.Fatal("continuation failed to recheck project ownership")
	}
	allowed = true
	result, err = list(grant, cursor)
	if err != nil {
		t.Fatal(err)
	}
	page = result.View.(Page)
	if page.Next != "" || page.Partial || len(page.Issues) != 2 || page.Issues[0].ID != "j.12.1001.1001" || page.Issues[1].ID != "j.13.2000.2000" {
		t.Fatal("lost results after the row limit or crossed projects with an old cursor")
	}
	expiredToken = true
	if _, err := list(grant, cursor); err != stale {
		t.Fatal("invalid upstream cursor did not request a refresh")
	}
}

func TestIssueListGitHubRequestAndByteLimits(t *testing.T) {
	grant := Binding{
		Account:   Account{ID: "g", Host: "github.com", Provider: "github", Scopes: []string{"example/app"}},
		Principal: "4", Token: "sandbox", Containers: map[string]string{"example/app": "3"},
	}
	missing := false
	rt := func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/user":
			return ok(`{"id":4,"login":"demo"}`)
		case "/repos/example/app":
			return ok(`{"id":3,"full_name":"example/app"}`)
		case "/repos/example/app/issues":
			page, _ := strconv.Atoi(r.URL.Query().Get("page"))
			if page <= 12 {
				// Pull requests count towards GitHub's page size but are not tasks.
				return ok("[" + strings.Repeat(`{"pull_request":{}},`, 99) + `{"pull_request":{}}]`)
			}
			if page == 13 {
				if missing {
					return ok("[]")
				}
				title := strings.Repeat("a", 370<<10)
				return ok(fmt.Sprintf(`[{"id":1,"number":1,"title":"%s","updated_at":"today"},{"id":2,"number":2,"title":"%s","updated_at":"today"}]`, title, title))
			}
		}
		t.Fatal("unexpected request")
		return nil, nil
	}
	list := func(cursor string) (Page, error) {
		result, err := execute(t, rt, []Binding{grant}, "issue.list", args{"id": "g", "cursor": cursor})
		if err != nil {
			return Page{}, err
		}
		return result.View.(Page), nil
	}
	page, err := list("")
	if err != nil || len(page.Issues) != 0 || page.Next == "" || page.Partial {
		t.Fatal("lost continuation after the request limit", err)
	}
	page, err = list(page.Next)
	if err != nil || len(page.Issues) != 1 || page.Issues[0].ID != "g.3.1.1" || page.Next == "" || page.Partial {
		t.Fatal("lost continuation after a large row", err)
	}
	missing = true
	if _, err := list(page.Next); err != stale {
		t.Fatal("silently skipped changed page")
	}
	missing = false
	page, err = list(page.Next)
	if err != nil || len(page.Issues) != 1 || page.Issues[0].ID != "g.3.2.2" || page.Next != "" || page.Partial {
		t.Fatal("lost a row when resuming inside a provider page", err)
	}
}

func TestAssigneeLabelsReserveSelfAndUnassigned(t *testing.T) {
	for p, want := range map[person]string{
		{AccountID: "self", DisplayName: "Demo"}:    "You",
		{AccountID: "other", DisplayName: "You"}:    "You (user)",
		{ID: "7", Login: "@Unassigned"}:             "Unassigned (user)",
		{AccountID: "different", DisplayName: "Jo"}: "Jo",
	} {
		if got := p.name("self"); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}

// The end of a ticket is told apart from work that came after it.
func TestATicketSaysWhenItsPhaseChanged(t *testing.T) {
	jira := &client{Binding: Binding{Account: Account{ID: "j", Provider: "jira"}}, scope: "APP", container: "12"}
	at := func(text string) string {
		t.Helper()
		var row jiraIssue
		if err := json.Unmarshal([]byte(`{"id":"1","key":"APP-1","fields":{"project":{"id":"12","key":"APP"},"updated":"today","statuscategorychangedate":`+text+`}}`), &row); err != nil {
			t.Fatal(err)
		}
		issue, err := jira.jira(row, true, "")
		if err != nil {
			t.Fatal(err)
		}
		return issue.Moved
	}
	if got := at(`"2026-12-27T11:33:05.123+0100"`); got != "2026-12-27T10:33:05Z" {
		t.Fatal(got)
	}
	// Some sites leave it out, and nobody guesses then.
	if at("null") != "" || at(`"yesterday"`) != "" {
		t.Fatal("a time that Jira did not give")
	}
	asked := ""
	jira.ctx, jira.transport = t.Context(), transport(func(r *http.Request) (*http.Response, error) {
		asked = r.URL.Query().Get("fields")
		return ok(`{"issues":[]}`)
	})
	if _, _, err := jira.search("project = 12", "", ""); err != nil || !strings.Contains(asked, ",statuscategorychangedate,") {
		t.Fatal("the lists do not ask for it", asked, err)
	}
	github := &client{Binding: Binding{Account: Account{ID: "g", Provider: "github"}}, scope: "example/app", container: "3"}
	closed := githubIssue{ID: "8", Number: "1", Updated: "a", State: "closed", Closed: "2026-12-27T10:33:05Z"}
	issue, err := github.github(closed, true)
	if err != nil || issue.Phase != "done" || issue.Moved != closed.Closed {
		t.Fatal(issue.Moved, err)
	}
	// GitHub has no time for an issue that somebody opened again.
	closed.State, closed.Closed = "open", ""
	if issue, err = github.github(closed, true); err != nil || issue.Phase != "todo" || issue.Moved != "" {
		t.Fatal(issue.Moved, err)
	}
}
