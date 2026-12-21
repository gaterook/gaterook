package workspace

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/appversion"
)

func TestSnapshotApplicationVersion(t *testing.T) {
	s := runWorkspace(t)
	snapshot, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil || snapshot.(map[string]any)["appVersion"] != appversion.Version {
		t.Fatal("workspace version missing or inconsistent", err)
	}
}

func TestTaskDefaultIsSeparateFromSavedFilters(t *testing.T) {
	s := runWorkspace(t)
	for _, body := range []string{
		`{"id":"tasksMine","value":"false"}`, `{"id":"tasksMine","value":null}`,
		`{"id":"tasksMine","value":[]}`, `{"id":"filters","value":true}`,
		`{"id":"bindings","value":[]}`,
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
	} {
		if _, err := s.Handle(t.Context(), "preferences.save", []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	for id, want := range map[string]string{"tasksMine": "false", "filters": `[{"name":"Team"}]`} {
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
	id := added.(map[string]string)["id"]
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
	st.Runs = []run{{summary: summary{ID: "run-a", Revision: 7, Status: "Needs you"}, Questions: []agents.Question{{ID: "consent-expired"}}, Session: "private resume handle", Directory: "private directory"}}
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
	if e != nil || st.Runs[0].Status != "Interrupted" || st.Runs[0].Revision != 8 || len(st.Runs[0].Questions) != 0 || st.Drafts["launch"].Text != "first" || st.Drafts["run-a"].Text != "separate" {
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
}
