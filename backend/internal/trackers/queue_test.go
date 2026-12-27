package trackers

import (
	"net/http"
	"slices"
	"strings"
	"testing"
)

func keysOf(rows []Issue) (list []string) {
	for _, i := range rows {
		list = append(list, i.Key)
	}
	return list
}

func TestTheQueueOfJira(t *testing.T) {
	row := func(id, key, project, kind, category string) string {
		return `{"id":"` + id + `","key":"` + key + `","fields":{"summary":"A task","updated":"r","project":` + project + `,"issuetype":{"id":"1","name":"` + kind + `"},"status":{"name":"Open","statusCategory":{"key":"` + category + `"}}}}`
	}
	asked := ""
	foreign := false
	rt := transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/rest/api/3/myself":
			return ok(`{"accountId":"self","displayName":"Me","emailAddress":"dev@example.org"}`)
		case "/rest/api/3/project/APP":
			return ok(`{"id":"12","key":"APP"}`)
		case "/rest/api/3/project/WEB":
			return ok(`{"id":"13","key":"WEB"}`)
		case "/rest/api/3/search/jql":
			asked = r.URL.Query().Get("jql")
			if foreign {
				return ok(`{"issues":[` + row("9", "OPS-1", `{"id":"14","key":"OPS"}`, "Task", "new") + `]}`)
			}
			return ok(`{"issues":[` + strings.Join([]string{
				row("1", "WEB-7", `{"id":"13","key":"WEB"}`, "Bug", "new"),
				row("2", "APP-2", `{"id":"12","key":"APP"}`, "Epic", "new"),
				row("3", "APP-9", `{"id":"12","key":"APP"}`, "Task", "indeterminate"),
				row("4", "APP-1", `{"id":"12","key":"APP"}`, "Task", "new"),
			}, ",") + `]}`)
		}
		t.Error("unexpected request", r.URL.Path)
		return ok("{}")
	})
	read := func(which string) ([]Issue, error) {
		c := &client{ctx: t.Context(), transport: rt, memory: &memory{}, readOnly: true}
		return c.queue([]Binding{jiraAccount()}, "j", which)
	}
	for which, filter := range map[string]string{QueueMine: "assignee = currentUser()", QueueSprint: "sprint in openSprints()", QueueLabel: `labels = "autopilot"`} {
		// Jira knows the order of its priorities. An epic and a ticket that somebody has begun stay out.
		rows, err := read(which)
		if err != nil || !slices.Equal(keysOf(rows), []string{"WEB-7", "APP-1"}) {
			t.Fatal(which, keysOf(rows), err)
		}
		if want := `project in (12, 13) AND statusCategory = "To Do" AND ` + filter + " ORDER BY priority DESC, created ASC"; asked != want {
			t.Errorf("%s: %s", which, asked)
		}
	}
	if _, err := read(`mine" OR project = 14`); err != invalid {
		t.Error("took a query", err)
	}
	if foreign = true; true {
		if _, err := read(QueueMine); err != denied {
			t.Error("took a ticket of another project", err)
		}
	}
}

func TestTheQueueOfGitHub(t *testing.T) {
	account := Binding{
		Account:   Account{ID: "g", Host: "github.com", Provider: "github", Scopes: []string{"example/web", "example/app"}},
		Principal: "4", Token: "sandbox-token", Containers: map[string]string{"example/app": "3", "example/web": "5"},
	}
	rt := transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/user":
			return ok(`{"id":4,"login":"demo"}`)
		case "/repos/example/app":
			return ok(`{"id":3,"full_name":"example/app"}`)
		case "/repos/example/web":
			return ok(`{"id":5,"full_name":"example/web"}`)
		case "/repos/example/app/issues":
			if q := r.URL.Query(); q.Get("state") != "open" || q.Get("labels") != "" && q.Get("labels") != AutopilotLabel {
				t.Error(r.URL.RawQuery)
			}
			return ok(`[{"id":21,"number":11,"updated_at":"a","state":"open","assignees":[{"id":4,"login":"demo"}]},
				{"id":22,"number":2,"updated_at":"a","state":"open","assignees":[{"id":4,"login":"demo"},{"id":7,"login":"ann"}]},
				{"id":23,"number":3,"updated_at":"a","state":"open","assignees":[{"id":7,"login":"ann"}]},
				{"id":24,"number":4,"updated_at":"a","state":"open","pull_request":{},"assignees":[{"id":4,"login":"demo"}]}]`)
		case "/repos/example/web/issues":
			return ok(`[{"id":31,"number":1,"updated_at":"a","state":"open","assignees":[{"id":4,"login":"demo"}]}]`)
		}
		t.Error("unexpected request", r.URL.Path)
		return ok("[]")
	})
	read := func(which string) []Issue {
		t.Helper()
		c := &client{ctx: t.Context(), transport: rt, memory: &memory{}, readOnly: true}
		rows, err := c.queue([]Binding{account}, "g", which)
		if err != nil {
			t.Fatal(which, err)
		}
		return rows
	}
	if got := keysOf(read(QueueMine)); !slices.Equal(got, []string{"app#2", "app#11", "web#1"}) {
		t.Error("the oldest of each repository comes first:", got)
	}
	if got := keysOf(read(QueueLabel)); len(got) != 4 {
		t.Error(got)
	}
	if got := read(QueueSprint); len(got) != 0 {
		t.Error("GitHub has no sprint", got)
	}
}
