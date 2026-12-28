package agents

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestAnIdeaIsOneLineOfPlainText(t *testing.T) {
	var got []Idea
	req := Request{Notice: func(i Idea) (string, error) { got = append(got, i); return "Noted.", nil }}
	call := func(req Request, change func(map[string]any)) error {
		args := map[string]any{"kind": "slow", "title": "Speed up the\norder page", "fact": "Opens in 2.8 s, last week in 0.9 s", "why": "Everybody who looks for an order waits.", "done": []string{"The page opens within a second."},
			"url": "http://localhost:4317/orders?page=2"}
		change(args)
		raw, _ := json.Marshal(args)
		_, err := invokeTool(t.Context(), req, nil, IdeaTool, raw)
		return err
	}
	if err := call(req, func(map[string]any) {}); err != nil || len(got) != 1 || got[0].Title != "Speed up the order page" || got[0].Done[0] == "" {
		t.Fatal(err, got)
	}
	if err := call(Request{}, func(map[string]any) {}); err != noIdeas {
		t.Error("an ordinary conversation collects ideas", err)
	}
	for name, change := range map[string]func(map[string]any){
		"an unknown kind":     func(a map[string]any) { a["kind"] = "feature" },
		"no fact":             func(a map[string]any) { a["fact"] = " " },
		"a long title":        func(a map[string]any) { a["title"] = strings.Repeat("a", maxIdeaTitle+1) },
		"no criteria":         func(a map[string]any) { a["done"] = []string{} },
		"an empty criterion":  func(a map[string]any) { a["done"] = []string{"It works", "\u200b"} },
		"too many criteria":   func(a map[string]any) { a["done"] = slices.Repeat([]string{"It works"}, maxIdeaDone+1) },
		"a local file":        func(a map[string]any) { a["url"] = "file:///etc/hosts" },
		"a sign-in":           func(a map[string]any) { a["url"] = "https://me:secret@example.com" },
		"an unknown argument": func(a map[string]any) { a["start"] = true },
		"gone with more":      func(a map[string]any) { a["gone"] = "x" },
	} {
		if err := call(req, change); err == nil {
			t.Error("took", name)
		}
	}
	if raw := json.RawMessage(`{"gone":"ABC"}`); len(got) != 1 {
		t.Fatal(got)
	} else if _, err := invokeTool(t.Context(), req, nil, IdeaTool, raw); err != nil || got[1].Gone != "ABC" {
		t.Error(err, got)
	}
}

func TestIdeasAreForAssistOnly(t *testing.T) {
	names := func(req Request) (list []string) {
		for _, tool := range req.offered(1) {
			list = append(list, tool["name"].(string))
		}
		return list
	}
	if slices.Contains(names(Request{}), IdeaTool) || !slices.Contains(names(Request{Notice: func(Idea) (string, error) { return "", nil }}), IdeaTool) {
		t.Error("the tool is offered to the wrong turns")
	}
	// A look at Production reports what it saw and nothing else.
	if reads(IdeaTool, json.RawMessage(`{}`)) || !reads(SiteTool, json.RawMessage(`{"action":"console"}`)) {
		t.Error("wrong rights on Production")
	}
}
