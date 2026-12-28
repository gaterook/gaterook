package agents

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestAnAgentSaysWhatFitsNext(t *testing.T) {
	var got Next
	req := Request{Agent: "codex", Directories: []string{t.TempDir()}, team: newTeam(func(Event) {})}
	call := func(r Request, args string) (string, error) {
		result, err := invokeTool(t.Context(), r, nil, NextTool, json.RawMessage(args))
		return result.Text, err
	}
	valid := `{"steps":[{"label":"Run the window tests"}]}`
	if _, err := call(req, valid); !errors.Is(err, noSteps) {
		t.Fatal("took steps that nobody asked for", err)
	}
	req.Suggest = func(next Next) error {
		got = next
		return nil
	}
	for _, bad := range []string{
		``, `null`, `{}`, `{"steps":[]}`, `{"actions":[]}`, `{"actions":[],"steps":[]}`, `{"actions":["merge","merge"]}`, `{"actions":["deploy"]}`, `{"actions":["Merge"]}`,
		`{"actions":"merge"}`, `{"actions":["test_on_dev","merge","pull_request","code_review"]}`, `{"actions":["merge"],"steps":[{"label":""}]}`, `{"steps":[{"label":""}]}`, `{"steps":[{"label":" \n\u202e "}]}`, `{"steps":[{"detail":"x"}]}`, `{"steps":["Run the tests"]}`,
		`{"steps":[{"label":"Test it"},{"label":"test it"}]}`, `{"steps":[{"label":"1"},{"label":"2"},{"label":"3"},{"label":"4"}]}`,
		`{"steps":[{"label":"Test it","command":"rm -rf ."}]}`,
	} {
		if _, err := call(req, bad); !errors.Is(err, badNext) {
			t.Error("took", bad, err)
		}
	}
	if got.Steps != nil || got.Actions != nil {
		t.Fatal(got)
	}
	long := strings.Repeat("ж", maxNextLabel+20)
	if _, err := call(req, `{"steps":[{"label":" Run the\nwindow tests\u202e ","detail":"Opens\tthe app"},{"label":"`+long+`"}]}`); err != nil {
		t.Fatal(err)
	}
	if want := []NextStep{{"Run the window tests", "Opens the app"}, {Label: strings.Repeat("ж", maxNextLabel-1) + "…"}}; !slices.Equal(got.Steps, want) || got.Actions != nil {
		t.Fatalf("%+v", got)
	}
	// The agent of a conversation from before knows no actions. An empty list says something else.
	if _, err := call(req, `{"actions":["pull_request","code_review"]}`); err != nil || !slices.Equal(got.Actions, []string{"pull_request", "code_review"}) || len(got.Steps) != 0 {
		t.Fatal(got, err)
	}
	if _, err := call(req, `{"actions":[],"steps":[{"label":"Go on with the metrics"}]}`); err != nil || got.Actions == nil || len(got.Actions) != 0 || len(got.Steps) != 1 {
		t.Fatal(got, err)
	}
	// A helper sees only its part of the work.
	req.team.start("helper", "Read the tests")
	req.team.acts("call", "helper")
	if text, err := call(req.by("call"), valid); !errors.Is(err, mainOnly) || text != mainOnly.Error() {
		t.Fatal("a subagent offered steps", text, err)
	}
	if _, err := call(req.by("other"), valid); err != nil || got.Steps[0].Label != "Run the window tests" {
		t.Fatal(got, err)
	}
	req.ReadOnly = true
	if _, err := call(req, valid); err == nil {
		t.Fatal("a check offered steps")
	}
}

func TestAnAgentShowsItsPlan(t *testing.T) {
	var got []PlanStep
	req := Request{Agent: claudeID, Directories: []string{t.TempDir()}, Suggest: func(Next) error { return nil }, team: newTeam(func(Event) {})}
	call := func(r Request, args string) error {
		_, err := invokeTool(t.Context(), r, nil, PlanTool, json.RawMessage(args))
		return err
	}
	valid := `{"steps":[{"step":" Read the window ","status":"completed"},{"step":"Change it","status":"in_progress"},{"step":"Test it","status":"pending"}]}`
	if err := call(req, valid); !errors.Is(err, noSteps) {
		t.Fatal(err)
	}
	req.planned = func(steps []PlanStep) error {
		got = steps
		return nil
	}
	for _, bad := range []string{``, `{}`, `{"steps":[]}`, `{"steps":[{"step":" ","status":"pending"}]}`, `{"steps":[{"step":"Read","status":"done"}]}`, `{"steps":[{"step":"Read"}]}`} {
		if err := call(req, bad); !errors.Is(err, badPlan) {
			t.Error("took", bad, err)
		}
	}
	if err := call(req, valid); err != nil || !slices.Equal(got, []PlanStep{{"Read the window", "done"}, {"Change it", "current"}, {"Test it", "pending"}}) {
		t.Fatalf("%+v %v", got, err)
	}
	req.team.start("helper", "Read the tests")
	if err := call(req.by("helper"), valid); !errors.Is(err, mainOnly) {
		t.Fatal("a subagent replaced the plan", err)
	}
}

func TestTheDeveloperFollowsOnePlan(t *testing.T) {
	var got []string
	others, planned := onePlan(func(ev Event) {
		name := ev.Kind
		if len(ev.Plan) > 0 {
			name = ev.Plan[0].Text
		}
		got = append(got, name)
	})
	plan := func(text string) []PlanStep { return []PlanStep{{text, "current"}} }
	// The list that an app reports itself counts until the agent shows a plan.
	others(Event{Kind: "plan", Plan: plan("its own list")})
	if err := planned(plan("the plan")); err != nil {
		t.Fatal(err)
	}
	others(Event{Kind: "plan", Plan: plan("its own list")})
	others(Event{Kind: "message", Text: "Done"})
	if err := planned(plan("the plan, one step on")); err != nil {
		t.Fatal(err)
	}
	if want := []string{"its own list", "the plan", "message", "the plan, one step on"}; !slices.Equal(got, want) {
		t.Fatal(got)
	}
}

func TestStepsAreOfferedForWorkOnFiles(t *testing.T) {
	has := func(r Request, tool string) bool {
		return slices.ContainsFunc(r.offered(1), func(f fields) bool { return f["name"] == tool })
	}
	take := func(Next) error { return nil }
	folder := []string{t.TempDir()}
	for _, app := range []string{"codex", claudeID, "cursor", "copilot", "antigravity"} {
		r := Request{Agent: app, Directories: folder, Suggest: take}
		if !has(r, NextTool) || !has(r, PlanTool) {
			t.Error(app, "cannot show its plan or offer steps")
		}
	}
	for name, r := range map[string]Request{
		"a chat without folders": {Agent: claudeID, Suggest: take}, "a test": {Agent: claudeID, Directories: folder},
		"a turn that only reads": {Agent: claudeID, Directories: folder, Suggest: take, ReadOnly: true},
		"a single answer":        {Agent: claudeID, Suggest: take, Once: true},
	} {
		if r.guided() || has(r, NextTool) || has(r, PlanTool) {
			t.Error("offered for", name)
		}
	}
}

func TestAnAgentKnowsWhoGoesOnAfterItsTurn(t *testing.T) {
	r := Request{Agent: "codex", Directories: []string{t.TempDir()}, Suggest: func(Next) error { return nil }}
	if r.nextGuide() != NextGuide {
		t.Error("the developer chooses what comes next, and the agent does not offer it")
	}
	// Nobody presses a button there, so an offer would only cost another turn.
	if r.Finishes = true; r.nextGuide() != FinishGuide || !strings.Contains(FinishGuide, NextTool) || strings.Contains(FinishGuide, "test_on_dev") {
		t.Error("an agent offers what comes by itself")
	}
}
