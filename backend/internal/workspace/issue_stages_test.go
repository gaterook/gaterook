package workspace

import (
	"context"
	"errors"
	"maps"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

func TestJiraStagesLearnOncePerProjectAndKeepManualChoices(t *testing.T) {
	s := ticketWorkspace(t)
	bindAccount(t, s, "codex", "private")
	bindAccount(t, s, "cursor", "other")
	if err := s.DB.Put("ticketDrafter", 0, map[string]string{"agent": "codex"}); err != nil {
		t.Fatal(err)
	}
	names := []string{"En validación", "Salida", "Work on it"}
	p := stageRequest{ID: "acme", Scope: "GR", Names: names}
	input := encodeRun(t, p)
	call := func(method string, p stageRequest) map[string]stageChoice {
		t.Helper()
		got, err := s.Handle(t.Context(), method, encodeRun(t, p))
		if err != nil {
			t.Fatal(err)
		}
		return got.(map[string]stageChoice)
	}
	manual := stageRequest{ID: "acme", Scope: "GR", Names: names[:1], Stage: "work"}
	sent := 0
	run := func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		sent++
		if !req.Quick || !req.Once || req.Agent != "codex" || req.Binding != "private" || req.Directory != "" || req.Directories != nil || req.Services != nil || req.Browser != nil || !strings.HasSuffix(req.Prompt, string(encodeRun(t, names))) || strings.Contains(req.Prompt, "acme") {
			t.Errorf("unexpected AI request: %+v", req)
		}
		// A manual change during a slow reply wins.
		call("issue.stages.set", manual)
		return replies(`["review","release","work"]`)(ctx, req, emit)
	}
	_, err := s.issueStages(t.Context(), "issue.stages.map", input, run)
	if err != nil {
		t.Fatal(err)
	}
	// A fresh service with the same profile needs no agent to read the choices.
	s = &Service{Root: s.Root, DB: s.DB, Ctx: t.Context()}
	want := map[string]stageChoice{names[0]: {Auto: "review", Manual: "work"}, names[1]: {Auto: "release"}, names[2]: {Auto: "work"}}
	got, err := s.issueStages(t.Context(), "issue.stages.map", input, run)
	if err != nil || sent != 1 || !maps.Equal(got.(map[string]stageChoice), want) {
		t.Fatal(got, err, sent)
	}
	manual.Stage = ""
	if reset := call("issue.stages.set", manual); reset[names[0]] != (stageChoice{Auto: "review"}) {
		t.Fatal(reset)
	}
	if got := call("issue.stages", stageRequest{ID: "other", Scope: "WEB"}); len(got) != 0 {
		t.Fatal("cross-account mapping", got)
	}
	account := jiraAccount("acme", "GR", "10")
	account.Scopes = append(account.Scopes, "WEB")
	account.Containers["WEB"] = "21"
	if err := s.DB.Put("bindings", 1, []trackers.Binding{account}); err != nil {
		t.Fatal(err)
	}
	if got := call("issue.stages", stageRequest{ID: "acme", Scope: "WEB"}); len(got) != 0 {
		t.Fatal("cross-project mapping", got)
	}
}

func TestJiraStagesRejectInvalidAndStaleAnswers(t *testing.T) {
	s := ticketWorkspace(t)
	p := stageRequest{ID: "acme", Scope: "GR", Names: []string{"Team check"}}
	input := encodeRun(t, p)
	never := func(context.Context, agents.Request, func(agents.Event)) error {
		t.Fatal("unexpected AI request")
		return nil
	}
	if _, err := s.issueStages(t.Context(), "issue.stages.map", input, never); !errors.Is(err, denied) {
		t.Fatal(err)
	}
	bindAccount(t, s, "codex", "private")
	for _, bad := range []stageRequest{
		{ID: "acme", Scope: "WEB", Names: p.Names},
		{ID: "acme", Scope: "GR", Names: []string{"two\nlines"}},
		{ID: "acme", Scope: "GR", Names: []string{"same", "same"}},
		{ID: "acme", Scope: "GR", Names: p.Names, Stage: "done"},
	} {
		if _, err := s.issueStages(t.Context(), "issue.stages.map", encodeRun(t, bad), never); err == nil {
			t.Fatal(bad)
		}
	}
	for _, reply := range []string{`["done"]`, `["review","work"]`, `{"Team check":"work"}`, `["review"] extra`} {
		if _, err := s.issueStages(t.Context(), "issue.stages.map", input, replies(reply)); err == nil {
			t.Fatal(reply)
		}
	}
	for _, change := range []string{"agent", "jira"} {
		run := func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
			if change == "agent" {
				bindAccount(t, s, "codex", "another")
			} else if err := s.DB.Put("bindings", 1, []trackers.Binding{}); err != nil {
				t.Fatal(err)
			}
			return replies(`["review"]`)(ctx, req, emit)
		}
		if _, err := s.issueStages(t.Context(), "issue.stages.map", input, run); !errors.Is(err, stale) {
			t.Fatal(change, err)
		}
	}
	if _, err := s.Handle(t.Context(), "issue.stages", []byte(`{"id":"acme","scope":"GR"}`)); !errors.Is(err, denied) {
		t.Fatal(err)
	}
}
