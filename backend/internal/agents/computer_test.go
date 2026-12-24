package agents

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestComputerActionsTakeOnlyTheirOwnArguments(t *testing.T) {
	for raw, level := range map[string]string{
		`{"action":"apps"}`: LevelFull,
		`{"action":"request","apps":["TextEdit","/Users/me/build/Shop.app"],"reason":"Check how the report prints"}`: LevelFull,
		`{"action":"open","app":"TextEdit"}`:                                                      LevelView,
		`{"action":"windows"}`:                                                                    LevelView,
		`{"action":"screenshot","app":"TextEdit","window":4123,"scale":0.5}`:                      LevelView,
		`{"action":"zoom","region":[0,10,200.5,80]}`:                                              LevelView,
		`{"action":"find","text":"Сохранить","role":"button"}`:                                    LevelView,
		`{"action":"click","x":0,"y":0}`:                                                          LevelClick,
		`{"action":"click","element":0,"count":2,"look":true}`:                                    LevelClick,
		`{"action":"click","x":10.5,"y":20,"button":"right"}`:                                     LevelFull,
		`{"action":"scroll","x":1,"y":1,"dy":-300}`:                                               LevelClick,
		`{"action":"select","element":3,"option":"Letter"}`:                                       LevelClick,
		`{"action":"select","element":3,"option":"Copy","button":"right"}`:                        LevelFull,
		`{"action":"type","text":"Résumé 💡\n\tsecond line"}`:                                      LevelFull,
		`{"action":"type","element":4,"text":"","replace":true}`:                                  LevelFull,
		`{"action":"key","key":"cmd+s","count":2}`:                                                LevelFull,
		`{"action":"drag","path":[1,2,30,40,50,60]}`:                                              LevelFull,
		`{"action":"focus","element":2}`:                                                          LevelFull,
		`{"action":"menu"}`:                                                                       LevelFull,
		`{"action":"menu","menu":["File","Export as PDF…"]}`:                                      LevelFull,
		`{"action":"show","window":7}`:                                                            LevelClick,
		`{"action":"release"}`:                                                                    LevelView,
		`{"action":"batch","steps":[{"action":"click","x":1,"y":2},{"action":"scroll","dy":40}]}`: LevelClick,
		`{"action":"batch","look":true,"steps":[{"action":"click","x":1,"y":2},{"action":"type","text":"a"},{"action":"key","key":"return"}]}`: LevelFull,
	} {
		a, err := ParseComputerAction([]byte(raw))
		if err != nil {
			t.Error(raw, err)
		} else if a.Level() != level {
			t.Error(raw, "needs", a.Level())
		}
	}
	for raw, word := range map[string]string{
		`[]`: "one JSON object", `{"action":"click","action":"type"}`: "one JSON object", `{"action":"run"}`: "no action", `{"Action":"apps"}`: "no Action",
		`{"action":"apps","app":"TextEdit"}`: "takes no app", `{"action":"open"}`: "needs app", `{"action":"open","app":" "}`: "name of an app",
		`{"action":"open","app":"Text\u202eEdit"}`: "name of an app",
		`{"action":"request","apps":["TextEdit"]}`: "needs reason", `{"action":"request","apps":[],"reason":"x"}`: "1 to 8", `{"action":"request","apps":["a","b","c","d","e","f","g","h","i"],"reason":"x"}`: "1 to 8",
		`{"action":"click","x":1}`: "belong together", `{"action":"click","x":1,"y":1,"element":2}`: "either x and y", `{"action":"click","x":-1,"y":1}`: "pixels", `{"action":"click","x":"1","y":1}`: "wrong type",
		`{"action":"click","element":1.5}`: "wrong type", `{"action":"click","element":-1}`: "either x and y", `{"action":"click","count":4,"element":1}`: "too high", `{"action":"click","element":1,"button":"middle"}`: "left or right",
		`{"action":"click","element":1,"pid":42}`: "no pid", `{"action":"click","element":1,"bundleId":"x"}`: "no bundleId",
		`{"action":"type","text":""}`: "1 to 20000", `{"action":"type","text":"a\u0007"}`: "control characters", `{"action":"type","text":"\ud800"}`: "", `{"action":"type","text":"x","look":"yes"}`: "wrong type",
		`{"action":"key","key":""}`: "return or cmd+s", `{"action":"scroll","x":1,"y":1}`: "dx or dy", `{"action":"scroll","dy":1e9}`: "too long",
		`{"action":"drag","path":[1,2]}`: "2 to 40 points", `{"action":"drag","path":[1,2,3]}`: "2 to 40 points", `{"action":"drag","path":[1,2,3,-4]}`: "2 to 40 points",
		`{"action":"zoom","region":[10,10,5,5]}`: "left, top", `{"action":"zoom","region":[1,2,3]}`: "left, top", `{"action":"find"}`: "text or role", `{"action":"focus"}`: "needs a place",
		`{"action":"screenshot","scale":2}`: "0.1 to 1", `{"action":"window","window":0}`: "no action", `{"action":"windows","window":3}`: "takes no window", `{"action":"screenshot","window":0}`: "a number from windows",
		`{"action":"batch","steps":[]}`: "1 to 20 steps", `{"action":"batch","steps":[{"action":"screenshot"}]}`: "Step 1", `{"action":"batch","steps":[{"action":"click","element":1},{"action":"click","element":1,"window":4}]}`: "Step 2",
		`{"action":"batch","steps":[{"action":"batch","steps":[]}]}`: "no action", `{"action":"batch","steps":[{"action":"request","apps":["a"],"reason":"b"}]}`: "no action",
	} {
		if a, err := ParseComputerAction([]byte(raw)); err == nil || !strings.Contains(err.Error(), word) || !strings.HasSuffix(err.Error(), "Nothing was done.") {
			t.Error("accepted or badly explained", raw, a, err)
		}
	}
	// The schema that an agent reads names the same actions and arguments.
	_, _, properties := computerTool()
	listed := properties["action"].(fields)["enum"].([]string)
	if len(listed) != len(computerArguments) || slices.ContainsFunc(listed, func(name string) bool { _, ok := computerArguments[name]; return !ok }) {
		t.Error("the schema and the parser have other actions", listed)
	}
	if len(properties) != len(computerNames) || slices.ContainsFunc(computerNames, func(name string) bool { return properties[name] == nil }) {
		t.Error("the schema and the parser have other arguments")
	}
}

func TestComputerIsOfferedToEveryApp(t *testing.T) {
	names := func(r Request) (list []string) {
		for _, tool := range r.offered(1) {
			list = append(list, tool["name"].(string))
		}
		return list
	}
	computer := func(context.Context, ComputerAction) (BrowserResult, error) { return BrowserResult{}, nil }
	if list := names(Request{}); slices.Contains(list, ComputerTool) {
		t.Fatal("offered on a computer that cannot do it", list)
	}
	if list := names(Request{Computer: computer}); !slices.Contains(list, ComputerTool) || slices.Contains(list, "workspace_user_tab") {
		t.Fatal(list)
	}
	if list := names(Request{Computer: computer, Once: true}); len(list) != 0 {
		t.Fatal(list)
	}
	if err := Run(t.Context(), Request{Agent: "codex", Binding: "account", Prompt: "Hi", Once: true, Computer: computer}, func(Event) {}); !errors.Is(err, invalid) {
		t.Fatal("one answer with the apps of the computer", err)
	}
	if _, err := invokeTool(t.Context(), Request{}, nil, ComputerTool, json.RawMessage(`{"action":"apps"}`)); err == nil {
		t.Fatal("answered on a computer that cannot do it")
	}
	// A Codex conversation from before keeps the tool that this one replaced.
	if result, err := invokeTool(t.Context(), Request{Computer: computer}, nil, "workspace_app_window", json.RawMessage(`{"action":"request_access"}`)); err == nil || !strings.Contains(result.Text, "start a new run") {
		t.Fatal(result.Text, err)
	}
}

// The picture of a window reaches Codex and, through the bridge, every other app. The
// conversation learns which action it was, and nothing of what stands in the window.
func TestWindowPictureReachesTheAllowedApp(t *testing.T) {
	var got []ComputerAction
	var steps []Step
	live := true
	req := Request{Agent: "codex", current: func() bool { return live }, did: func(s Step) { steps = append(steps, s) }}
	req.Computer = func(_ context.Context, a ComputerAction) (BrowserResult, error) {
		got = append(got, a)
		switch a.Action {
		case "screenshot":
			return BrowserResult{Text: "private words", JPEG: "cGljdHVyZQ=="}, nil
		case "key":
			return BrowserResult{}, ComputerFailure{errors.New("private refusal")}
		case "menu":
			return BrowserResult{}, errors.New("Not allowed here.")
		}
		return BrowserResult{Text: "Done."}, nil
	}
	items, ok := codexTool(t.Context(), req, nil, ComputerTool, json.RawMessage(`{"action":"screenshot","app":"TextEdit"}`))
	if !ok || len(items) != 2 || items[0]["text"] != "private words" || items[1]["imageUrl"] != "data:image/jpeg;base64,cGljdHVyZQ==" {
		t.Fatal(items, ok)
	}
	b, _, err := openBridge(t.Context(), req, nil)
	if err != nil {
		t.Fatal(err)
	}
	through(t, b, 0, "initialize", fields{"protocolVersion": "2025-06-18"})
	through(t, b, 1, "tools/list", fields{})
	if text := through(t, b, 2, "tools/call", fields{"name": ComputerTool, "arguments": fields{"action": "screenshot"}}); !strings.Contains(text, `"mimeType":"image/jpeg"`) || !strings.Contains(text, "cGljdHVyZQ==") {
		t.Fatal(text)
	}
	for _, raw := range []string{`{"action":"type","text":"private text"}`, `{"action":"key","key":"return"}`, `{"action":"menu"}`, `{"action":"apps"}`, `{"action":"nothing"}`} {
		invokeTool(t.Context(), req, nil, ComputerTool, json.RawMessage(raw))
	}
	// An action that the app had is shown also when it failed. One that never left is not.
	if want := []Step{{Kind: "used", Name: "computer · screenshot"}, {Kind: "used", Name: "computer · screenshot"}, {Kind: "used", Name: "computer · type"}, {Kind: "used", Name: "computer · key"}}; !slices.Equal(steps, want) {
		t.Fatal(steps)
	}
	if len(got) != 6 {
		t.Fatal("an invalid action reached the desktop", got)
	}
	live = false
	if text := through(t, b, 3, "tools/call", fields{"name": ComputerTool, "arguments": fields{"action": "screenshot"}}); strings.Contains(text, "private words") {
		t.Fatal("a picture for an account that is gone")
	}
}

func TestNullMeansLeftOut(t *testing.T) {
	for _, raw := range []string{
		`{"action":"key","key":"return","element":null,"x":null,"y":null,"window":null,"app":null}`,
		`{"action":"click","element":4,"x":null,"y":null,"button":null,"count":null,"look":null}`,
		`{"action":"batch","steps":[{"action":"click","element":4,"x":null}],"app":null}`,
	} {
		if _, err := ParseComputerAction([]byte(raw)); err != nil {
			t.Error(raw, err)
		}
	}
	for raw, want := range map[string]string{
		`{"action":"type","text":null}`:                          "type needs text",
		`{"action":"click","x":4,"y":null}`:                      "x and y belong together",
		`{"action":"focus","element":null}`:                      "focus needs a place",
		`{"action":"batch","steps":null}`:                        "batch needs steps",
		`{"action":"request","apps":null,"reason":"Look at it"}`: "request needs apps",
	} {
		if _, err := ParseComputerAction([]byte(raw)); err == nil || !strings.Contains(err.Error(), want) {
			t.Error(raw, err)
		}
	}
}
