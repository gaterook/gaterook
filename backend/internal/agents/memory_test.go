package agents

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestTheMemoryIsOfferedToEveryApp(t *testing.T) {
	take := func(context.Context, MemoryAction) (string, error) { return "", nil }
	for _, app := range []string{"codex", claudeID, "cursor", "copilot", "antigravity"} {
		for name, want := range map[string]struct {
			req Request
			has bool
		}{
			"a run": {Request{Agent: app, Directories: []string{t.TempDir()}, Memory: take}, true}, "a chat without folders": {Request{Agent: app, Memory: take}, true},
			"a single answer": {Request{Agent: app, Memory: take, Once: true}, false}, "no memory": {Request{Agent: app}, false},
		} {
			if has := slices.ContainsFunc(want.req.offered(len(want.req.Directories)), func(f fields) bool { return f["name"] == MemoryTool }); has != want.has {
				t.Error(app, name, has)
			}
		}
	}
}

func TestAnAgentUsesTheMemory(t *testing.T) {
	var got []MemoryAction
	var steps []Step
	req := Request{Agent: "codex", team: newTeam(func(Event) {}), did: func(s Step) { steps = append(steps, s) }}
	call := func(r Request, args string) (string, error) {
		result, err := invokeTool(t.Context(), r, nil, MemoryTool, json.RawMessage(args))
		return result.Text, err
	}
	search, save := `{"action":"search","query":"retry limit"}`, `{"action":"save","scope":"task","title":"The limit is three","text":"See RetryPolicy.","words":["retries"]}`
	if _, err := call(req, search); err != unavailable {
		t.Fatal(err)
	}
	req.Memory = func(_ context.Context, a MemoryAction) (string, error) {
		got = append(got, a)
		return "done", nil
	}
	for _, good := range []string{search, save, `{"action":"search"}`, `{"action":"search","scope":"project","query":"x"}`, `{"action":"read","id":"ab12"}`, `{"action":"save","id":"ab12","title":"It is four"}`, `{"action":"forget","id":"ab12"}`} {
		if text, err := call(req, good); err != nil || text != "done" {
			t.Error(good, text, err)
		}
	}
	if len(got) != 7 || got[1].Title != "The limit is three" || !slices.Equal(got[1].Words, []string{"retries"}) || got[0].Query != "retry limit" {
		t.Fatalf("%+v", got)
	}
	// The conversation names the action, and none of the words.
	if steps[0] != (Step{Kind: "used", Name: "memory · search"}) || len(steps) != 7 {
		t.Fatal(steps)
	}
	for _, bad := range []string{
		``, `{}`, `{"action":"delete","id":"a"}`, `{"action":"read"}`, `{"action":"save","title":"Where?"}`, `{"action":"save","scope":"task"}`, `{"action":"save","scope":"everyone","title":"x"}`,
		`{"action":"forget","id":"a","title":"x"}`, `{"action":"search","query":"x","id":"a"}`, `{"action":"save","scope":"task","title":"x","by":"developer"}`, `{"action":"save","scope":"project","title":"x","project":"web"}`,
	} {
		if _, err := call(req, bad); !errors.Is(err, badMemory) {
			t.Error("took", bad, err)
		}
	}
	got = nil
	// A turn that only reads, and a helper of the agent, write nothing.
	reads := req
	reads.ReadOnly = true
	req.team.start("helper", "Read the tests")
	req.team.acts("call", "helper")
	helper := req.by("call")
	for name, r := range map[string]Request{"a check of Production": reads, "a subagent": helper} {
		if _, err := call(r, search); err != nil {
			t.Error(name, err)
		}
		for _, args := range []string{save, `{"action":"forget","id":"ab12"}`} {
			if _, err := call(r, args); err == nil {
				t.Error(name, "wrote", args)
			}
		}
	}
	if len(got) != 2 {
		t.Fatal(got)
	}
	if !strings.Contains(MemoryGuide, MemoryTool) || len(MemoryGuide) > 1200 {
		t.Error("the guide goes along with every turn", len(MemoryGuide))
	}
}
