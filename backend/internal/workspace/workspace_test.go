package workspace

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/appversion"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

func TestSnapshotApplicationVersion(t *testing.T) {
	s := runWorkspace(t)
	snapshot, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil || snapshot.(map[string]any)["appVersion"] != appversion.Version {
		t.Fatal("workspace version missing or inconsistent", err)
	}
}

func TestPreferencesAreSeparateAndChecked(t *testing.T) {
	s := runWorkspace(t)
	for _, body := range []string{
		`{"id":"tasksMine","value":"false"}`, `{"id":"tasksMine","value":null}`,
		`{"id":"tasksMine","value":[]}`, `{"id":"filters","value":true}`,
		`{"id":"bindings","value":[]}`, `{"id":"","value":[]}`,
		`{"id":"recent"}`, `{"id":"recent","value":null}`, `{"id":"recent","value":"r1"}`,
		`{"id":"recent","value":[1]}`, `{"id":"recent","value":[null]}`, `{"id":"recent","value":[""]}`,
		`{"id":"recent","value":["r1","r1"]}`, `{"id":"recent","value":[{"id":"r1","title":"Pay"}]}`,
		`{"id":"recent","value":["1","2","3","4","5","6","7","8","9","10","11","12","13"]}`,
		`{"id":"recent","value":["` + strings.Repeat("a", 181) + `"]}`,
		`{"id":"ticketDrafter","value":{"agent":"other"}}`, `{"id":"ticketDrafter","value":{"agent":"codex","text":"private"}}`,
		`{"id":"newTicket"}`, `{"id":"newTicket","value":null}`, `{"id":"newTicket","value":["j","PAY"]}`,
		`{"id":"newTicket","value":{"account":"j","scope":"PAY","title":"Refund"}}`, `{"id":"newTicket","value":{"account":1}}`,
		`{"id":"newTicket","value":{"account":"j","scope":"` + strings.Repeat("a", 201) + `"}}`,
	} {
		if _, err := s.Handle(t.Context(), "preferences.save", []byte(body)); err == nil {
			t.Fatalf("accepted invalid preference %s", body)
		}
	}
	if _, err := s.Handle(t.Context(), "preferences.get", []byte(`{"id":"bindings"}`)); err == nil {
		t.Fatal("preferences exposed a private record")
	}
	for _, body := range []string{
		`{"id":"filters","value":[{"name":"Team"}]}`, `{"id":"tasksMine","value":true}`, `{"id":"tasksMine","value":false}`,
		`{"id":"recent","value":["1","2","3","4","5","6","7","8","9","10","11","12"]}`,
		`{"id":"recent","value":[]}`, `{"id":"recent","value":["task/b.1","r1"]}`,
		`{"id":"ticketDrafter","value":{"agent":"cursor"}}`, `{"id":"ticketDrafter","value":{"agent":"codex"}}`,
		`{"id":"newTicket","value":{"account":"j","scope":""}}`, `{"id":"newTicket","value":{"account":"j","scope":"PAY"}}`,
	} {
		if _, err := s.Handle(t.Context(), "preferences.save", []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	for id, want := range map[string]string{
		"tasksMine": "false", "filters": `[{"name":"Team"}]`, "recent": `["task/b.1","r1"]`,
		"newTicket":     `{"account":"j","scope":"PAY"}`,
		"ticketDrafter": `{"agent":"codex"}`,
	} {
		got, err := s.Handle(t.Context(), "preferences.get", encodeRun(t, map[string]string{"id": id}))
		if err != nil || string(encodeRun(t, got)) != want {
			t.Fatalf("%s returned %s, %v", id, encodeRun(t, got), err)
		}
	}
}

func TestProjectGrantsAndRevisions(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	root, _ := setupRepository(t)
	if _, err := s.Handle(ctx, "project.save", encodeRun(t, Project{Name: "Forged", Folders: []string{root}})); err == nil {
		t.Fatal("raw path was accepted as a folder grant")
	}
	added, err := s.Handle(ctx, "repository.pick", encodeRun(t, map[string]string{"path": root}))
	if err != nil {
		t.Fatal(err)
	}
	id := added.(picked).ID
	project := Project{Name: " Sample ", Folders: []string{id}, Memory: "Use an isolated profile."}
	result, err := s.Handle(ctx, "project.save", encodeRun(t, project))
	if err != nil {
		t.Fatal(err)
	}
	saved := result.(Project)
	if saved.ID == "" || saved.Revision != 1 || saved.Name != "Sample" {
		t.Fatal("project identity")
	}
	project.Name = "sample"
	if _, err := s.Handle(ctx, "project.save", encodeRun(t, project)); err == nil {
		t.Fatal("duplicate name")
	}
	saved.Memory = "Use local fixtures."
	if _, err := s.Handle(ctx, "memory.save", encodeRun(t, saved)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Handle(ctx, "memory.save", encodeRun(t, saved)); err == nil {
		t.Fatal("stale revision")
	}
	snapshot, err := s.Handle(ctx, "workspace.snapshot", []byte("{}"))
	if err != nil || bytes.Contains(encodeRun(t, snapshot), []byte(root)) {
		t.Fatal("native path exposed in snapshot")
	}
	for _, method := range []string{"repository.branches", "private.repository.path", "repository.search"} {
		if _, err := s.Handle(ctx, method, []byte(`{"id":"ungranted"}`)); err == nil {
			t.Fatalf("%s permitted an unknown repository", method)
		}
	}
	// The developer gave this folder to one run. That is no permission to index it.
	loose, _ := setupRepository(t)
	added, err = s.Handle(ctx, "repository.pick", encodeRun(t, map[string]string{"path": loose}))
	if err != nil {
		t.Fatal(err)
	}
	id = added.(picked).ID
	if path, err := s.Handle(ctx, "private.repository.path", encodeRun(t, map[string]string{"id": id})); err != nil || path != loose {
		t.Fatal(path, err)
	}
	for method, input := range map[string]any{
		"repository.index":  map[string]any{"id": id, "enabled": true},
		"repository.search": map[string]any{"id": id, "query": ""},
	} {
		if _, err := s.Handle(ctx, method, encodeRun(t, input)); !errors.Is(err, denied) {
			t.Fatal(method, err)
		}
	}
}

func TestProjectDefaultBranches(t *testing.T) {
	s := runWorkspace(t)
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"api", "web", "notes", "other"} {
		st.Roots[id] = folder{Path: id, Name: id, Identity: id, Plain: id == "notes"}
	}
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	save := func(p Project) Project {
		t.Helper()
		result, err := s.Handle(t.Context(), "project.save", encodeRun(t, p))
		if err != nil {
			t.Fatal(err)
		}
		return result.(Project)
	}
	p := save(Project{Name: "Shop", Folders: []string{"api", "web", "notes"}})
	p.DefaultBranches = map[string]string{"api": "release/2.1", "web": "develop"}
	p.Folders = []string{"web", "api", "notes"}
	p = save(p)
	second := save(Project{Name: "Site", Folders: []string{"web"}, DefaultBranches: map[string]string{"web": "main"}})
	snapshot, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	projects := snapshot.(map[string]any)["projects"].([]Project)
	if !maps.Equal(projects[0].DefaultBranches, p.DefaultBranches) || !maps.Equal(projects[1].DefaultBranches, second.DefaultBranches) {
		t.Fatal("lost project or repository association", projects)
	}
	for _, bad := range []map[string]string{
		{"unknown": "main"}, {"other": "main"}, {"notes": "main"}, {"web": ""},
		{"api": "../web"}, {"api": "one\ntwo"}, {"web": strings.Repeat("a", 1025)},
	} {
		next := p
		next.DefaultBranches = bad
		if _, err := s.Handle(t.Context(), "project.save", encodeRun(t, next)); err == nil {
			t.Fatal("accepted invalid branch preference", bad)
		}
	}
	p.DefaultBranches = nil
	save(p)
	st, _, err = s.read()
	if err != nil || len(st.project(p.ID).DefaultBranches) != 0 || st.project(second.ID).DefaultBranches["web"] != "main" {
		t.Fatal("clearing a default affected the wrong project", err)
	}
}

func TestProjectFiltersAndOrigins(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	ctx := t.Context()
	repository := func(origin string) string {
		root, _ := setupRepository(t)
		if origin != "" {
			if err := exec.CommandContext(ctx, "/usr/bin/git", "-C", root, "remote", "add", "origin", origin).Run(); err != nil {
				t.Fatal(err)
			}
		}
		return root
	}
	var root string
	pick := func(origin string) string {
		root = repository(origin)
		added, err := s.Handle(ctx, "repository.pick", encodeRun(t, map[string]string{"path": root}))
		if err != nil {
			t.Fatal(err)
		}
		return added.(picked).ID
	}
	local, remote := pick(""), pick("git@github.com:Example/Web.git")
	project := Project{Name: "Web", Folders: []string{remote, local}, Sources: []string{"jira:WEB"}, Assignee: "You", Status: "In progress", Keyword: "checkout"}
	result, err := s.Handle(ctx, "project.save", encodeRun(t, project))
	if err != nil {
		t.Fatal(err)
	}
	saved := result.(Project)
	if saved.Assignee != "You" || saved.Status != "In progress" || saved.Keyword != "checkout" {
		t.Fatal("filters were not kept", saved)
	}
	for _, change := range []func(*Project){
		func(p *Project) { p.Assignee = strings.Repeat("a", 201) },
		func(p *Project) { p.Status = strings.Repeat("a", 201) },
		func(p *Project) { p.Keyword = strings.Repeat("a", 201) },
	} {
		next := saved
		change(&next)
		if _, err := s.Handle(ctx, "project.save", encodeRun(t, next)); !errors.Is(err, invalid) {
			t.Fatal("an oversized filter was accepted", err)
		}
	}
	found, err := s.Handle(ctx, "repository.origins", encodeRun(t, map[string]any{"ids": saved.Folders}))
	if err != nil || !maps.Equal(found.(map[string]string), map[string]string{remote: "example/web"}) {
		t.Fatal(found, err)
	}
	for _, ids := range [][]string{{remote, "ungranted"}, {}, make([]string, maxFolders+1)} {
		if _, err := s.Handle(ctx, "repository.origins", encodeRun(t, map[string]any{"ids": ids})); err == nil {
			t.Fatal("read the origin of a folder that was not given", ids)
		}
	}
	// The developer gave access to the repository that was in this folder then.
	if err := os.Rename(root, root+"-moved"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(repository("git@github.com:Example/Private.git"), root); err != nil {
		t.Fatal(err)
	}
	if found, err = s.Handle(ctx, "repository.origins", encodeRun(t, map[string]any{"ids": saved.Folders})); err != nil || len(found.(map[string]string)) != 0 {
		t.Fatal("told the origin of another repository", found, err)
	}
}

func TestSnapshotCountsWhatWasSaid(t *testing.T) {
	at := time.Date(2026, 9, 3, 10, 0, 0, 0, time.UTC)
	st := &state{Runs: []run{{Messages: []message{
		{Role: "You", Text: "Fix the export.", Time: at},
		{Role: "codex", Text: "Done.", Time: at.Add(time.Minute)},
		{Role: "You", Files: []string{"notes.md"}, Time: at.Add(2 * time.Minute)},
		{Role: "Status", Text: "The turn failed.", Time: at.Add(3 * time.Minute)},
		{Role: "codex", Time: at.Add(4 * time.Minute)},
	}}}}
	raw := encodeRun(t, st.snapshot(t.TempDir(), nil))
	if !bytes.Contains(raw, []byte(`"messages":3`)) || bytes.Contains(raw, []byte("Fix the export.")) {
		t.Fatal(string(raw))
	}
	if !bytes.Contains(raw, []byte(`"asked":"2026-09-03T10:02:00Z"`)) {
		t.Fatal("the last message of the developer has another time", string(raw))
	}
	// Messages of earlier versions have no time.
	st.Runs[0].Messages = []message{{Role: "You", Text: "Fix the export."}}
	if raw = encodeRun(t, st.snapshot(t.TempDir(), nil)); bytes.Contains(raw, []byte(`"asked"`)) {
		t.Fatal(string(raw))
	}
}

func TestDraftOwnershipAndRestart(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	save := func(id, text string, rev int64) error {
		_, e := s.Handle(ctx, "draft.save", encodeRun(t, map[string]any{"id": id, "draft": draft{Text: text, Revision: rev}}))
		return e
	}
	if save("unknown", "message", 0) == nil || save("launch", strings.Repeat("a", 10001), 0) == nil {
		t.Fatal("invalid draft accepted")
	}
	if err := save("launch", "first", 0); err != nil {
		t.Fatal(err)
	}
	if save("launch", "outdated", 0) == nil {
		t.Fatal("stale draft accepted")
	}
	st, n, e := s.read()
	if e != nil {
		t.Fatal(e)
	}
	st.Runs = []run{{summary: summary{ID: "run-a", Revision: 7, Status: "Needs you"}, Waiting: time.Now(), Questions: []agents.Question{{ID: "consent-expired"}}, Session: "private resume handle", Directory: "private directory"}}
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	if err := save("run-a", "separate", 0); err != nil {
		t.Fatal(err)
	}
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	st, _, e = s.read()
	if e != nil || st.Runs[0].Status != "Interrupted" || st.Runs[0].Revision != 8 || len(st.Runs[0].Questions) != 0 || !st.Runs[0].Waiting.IsZero() || st.Drafts["launch"].Text != "first" || st.Drafts["run-a"].Text != "separate" {
		t.Fatal("unsafe recovery")
	}
	for _, method := range []string{"run.items", "workspace.snapshot"} {
		input := []byte("{}")
		if method == "run.items" {
			input = []byte(`{"id":"run-a"}`)
		}
		result, e := s.Handle(ctx, method, input)
		if e != nil || bytes.Contains(encodeRun(t, result), []byte("private")) {
			t.Fatal("leaked worker metadata", method)
		}
	}
	if _, e = s.Handle(ctx, "run.answer", []byte(`{"id":"run-a","revision":7,"answers":{"consent-expired":"Approve"}}`)); e == nil {
		t.Fatal("reused stale approval")
	}
}

func TestTaskDraftsStayWithTheirTicket(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	list := []trackers.Binding{
		{Account: trackers.Account{ID: "jira", Provider: "jira", Scopes: []string{"PAY"}}, Containers: map[string]string{"PAY": "100"}},
		{Account: trackers.Account{ID: "waiting", Provider: "jira", Scopes: []string{"PAY"}, Pending: true}, Containers: map[string]string{"PAY": "100"}},
	}
	if err := s.DB.Put("bindings", 0, list); err != nil {
		t.Fatal(err)
	}
	save := func(id string, d draft) (any, error) {
		return s.Handle(ctx, "draft.save", encodeRun(t, map[string]any{"id": id, "draft": d}))
	}
	const ticket = "jira.100.7.7"
	for _, id := range []string{"", "launch", "jira", "jira.100.7", "jira.100.7.7.7", "jira.200.7.7", "jira.100.x.7", "other.100.7.7", "waiting.100.7.7", "../jira.100.7.7"} {
		if _, err := save("task/"+id, draft{Ticket: id, Text: "unowned"}); err == nil {
			t.Fatal("accepted a draft for an unknown ticket", id)
		}
	}
	if _, err := save("task/"+ticket, draft{Ticket: "jira.100.8.8", Text: "another ticket"}); err == nil {
		t.Fatal("accepted a draft that names another ticket")
	}
	if rev, err := save("task/"+ticket, draft{Ticket: ticket, Text: "keep the retry"}); err != nil || rev != int64(1) {
		t.Fatal(rev, err)
	}
	if _, err := save("task/"+ticket, draft{Ticket: ticket, Text: "outdated"}); !errors.Is(err, stale) {
		t.Fatal("replaced a newer draft", err)
	}
	if rev, err := save("launch", draft{Text: "a separate question"}); err != nil || rev != int64(1) {
		t.Fatal(rev, err)
	}
	// Every snapshot carries the drafts, so their total size is limited.
	large := strings.Repeat("a", 10000)
	var err error
	for i := 10; i < 200 && err == nil; i++ {
		id := fmt.Sprintf("jira.100.%d.%d", i, i)
		_, err = save("task/"+id, draft{Ticket: id, Text: large})
	}
	if err == nil || err.Error() != "LIMIT" {
		t.Fatal("unlimited task drafts", err)
	}
	st, _, err := s.read()
	if err != nil || st.Drafts["task/"+ticket].Text != "keep the retry" || st.Drafts["launch"].Text != "a separate question" {
		t.Fatal("a refused draft changed another", err)
	}
	if n := len(encodeRun(t, st.Drafts)); n > ipc.Limit/2 {
		t.Fatal("task drafts do not fit in a snapshot", n)
	}
	// The choices beside the text take the same space.
	const full = "jira.100.9.9"
	if _, err = save("task/"+full, draft{Ticket: full, Text: "a", Model: strings.Repeat("m", 50_000)}); err == nil || err.Error() != "LIMIT" {
		t.Fatal("a draft hides its size", err)
	}
	// Clearing the text removes the record. The next save starts again.
	if rev, err := save("task/"+ticket, draft{Ticket: ticket, Text: "  ", Revision: 1}); err != nil || rev != int64(0) {
		t.Fatal(rev, err)
	}
	if st, _, err = s.read(); err != nil || st.Drafts["task/"+ticket].Revision != 0 || len(st.Drafts) < 3 {
		t.Fatal("empty draft retained", err)
	}
	// Drafts of a disconnected account do not hold the shared limit.
	n, err := s.DB.Get("bindings", &list)
	if err != nil {
		t.Fatal(err)
	}
	list = []trackers.Binding{{Account: trackers.Account{ID: "next", Provider: "jira", Scopes: []string{"OPS"}}, Containers: map[string]string{"OPS": "300"}}}
	if err := s.DB.Put("bindings", n, list); err != nil {
		t.Fatal(err)
	}
	if _, err := save("task/next.300.1.1", draft{Ticket: "next.300.1.1", Text: large}); err != nil {
		t.Fatal(err)
	}
	if st, _, err = s.read(); err != nil || len(st.Drafts) != 2 {
		t.Fatal("kept drafts of a removed account", len(st.Drafts), err)
	}
}

func TestModelRefreshRequiresTheSameConnectedAccount(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	const id = "cursor"
	for _, raw := range []string{`{}`, `{"id":"cursor","account":"another"}`, `{"id":"cursor"}`} {
		if _, err := s.Handle(ctx, "agent.models", []byte(raw)); err == nil {
			t.Fatal("accepted unbound account or renderer-supplied identity")
		}
	}
	connect := func(key string) {
		st, rev, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		st.Connected[id] = true
		st.Bindings[id] = key
		if err := s.DB.Put("state", rev, st); err != nil {
			t.Fatal(err)
		}
	}
	connect("active")
	probe := func(ctx context.Context, provider, binding string, profile ...string) agents.App {
		if provider != id || binding != "active" || len(profile) != 1 {
			t.Fatal("untrusted probe scope")
		}
		app := agents.App{ID: id, Binding: binding, Ready: true}
		app.Models = []string{"example"}
		return app
	}
	if app, err := s.agentModels(ctx, id, probe); err != nil || len(app.Models) != 1 {
		t.Fatal(err)
	}
	for _, result := range []agents.App{
		{ID: id, Binding: "active", Ready: false},
		{ID: id, Binding: "other", Ready: true},
		{ID: id, CanSignIn: true},
	} {
		_, err := s.agentModels(ctx, id, func(context.Context, string, string, ...string) agents.App { return result })
		if err != stale {
			t.Fatal("did not invalidate the previous account catalog", err)
		}
	}
	app, err := s.agentModels(ctx, id, func(ctx context.Context, provider, binding string, profile ...string) agents.App {
		connect("other")
		return probe(ctx, provider, binding, profile...)
	})
	if err != stale || len(app.Models) > 0 {
		t.Fatal("released choices after an account switch")
	}
	// The app records the session that the choices came with, although nobody says anything there.
	r, file := kept(t, s, id, "active", 1)
	connect("active")
	read := func(life context.Context) {
		t.Helper()
		s.Ctx = life
		if _, err := s.agentModels(ctx, id, func(ctx context.Context, provider, binding string, profile ...string) agents.App {
			app := probe(ctx, provider, binding, profile...)
			app.Opened = strings.TrimPrefix(r.Session, r.Binding)
			return app
		}); err != nil {
			t.Fatal(err)
		}
		s.Wait()
	}
	if read(ctx); !gone(t, file) {
		t.Fatal("left the record of a session")
	}
	// GateRook ends at this moment, and the next start goes on.
	kept(t, s, id, "active", 1)
	ended, end := context.WithCancel(ctx)
	end()
	if read(ended); gone(t, file) {
		t.Fatal("this was not interrupted")
	}
	s.Ctx = ctx
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	if s.Wait(); !gone(t, file) {
		t.Fatal("left the record of a session after an interruption")
	}
}

// Deleting a project removes only the project. Its runs, folders and texts belong to the developer.
func TestDeletedProjectLeavesItsWork(t *testing.T) {
	s := runWorkspace(t)
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Roots["api"] = folder{Path: "/work/api", Name: "api"}
	st.Projects = []Project{{ID: "one", Name: "One", Folders: []string{"api"}, Revision: 3}, {ID: "two", Name: "Two", Folders: []string{"api"}, Revision: 1}}
	st.Assignments = map[string]string{"j.1.2.2": "one", "j.1.3.3": "two"}
	st.Drafts = map[string]draft{"launch": {Text: "Keep me", Project: "one", Revision: 1}, "task/j.1.3.3": {Project: "two", Revision: 1}}
	st.Runs = []run{{summary: summary{ID: "run", Project: "one", Status: "In review", Revision: 1}}}
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	remove := func(input string) error {
		_, err := s.Handle(t.Context(), "project.delete", []byte(input))
		return err
	}
	for _, input := range []string{`{}`, `{"id":"one"}`, `{"id":"one","revision":2}`, `{"id":"none","revision":3}`, `{"id":"one","revision":3,"files":true}`} {
		if remove(input) == nil {
			t.Error("deleted for", input)
		}
	}
	if err := remove(`{"id":"one","revision":3}`); err != nil {
		t.Fatal(err)
	}
	if st, _, err = s.read(); err != nil {
		t.Fatal(err)
	}
	if len(st.Projects) != 1 || st.Projects[0].ID != "two" || !reflect.DeepEqual(st.Assignments, map[string]string{"j.1.3.3": "two"}) {
		t.Error(st.Projects, st.Assignments)
	}
	if d := st.Drafts["launch"]; d.Text != "Keep me" || d.Project != undecided || st.Drafts["task/j.1.3.3"].Project != "two" {
		t.Error(st.Drafts)
	}
	if len(st.Runs) != 1 || st.Roots["api"].Path != "/work/api" {
		t.Error("its work is gone")
	}
}
