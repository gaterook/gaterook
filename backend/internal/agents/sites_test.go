package agents

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestSiteActionsHaveExactArguments(t *testing.T) {
	for _, raw := range []string{
		`{"action":"tabs"}`, `{"action":"open","url":"http://localhost:4173/orders?page=2#top"}`,
		`{"action":"open","url":"https://example.com","tab":"0d9f-A"}`, `{"action":"snapshot"}`, `{"action":"snapshot","ref":"e4","tab":"t1"}`,
		`{"action":"find","text":"Refund"}`, `{"action":"text","ref":"e4"}`, `{"action":"screenshot"}`, `{"action":"click","ref":"e4"}`,
		`{"action":"type","ref":"e4","text":""}`, `{"action":"type","ref":"e4","text":"Two\nlines 🌐"}`, `{"action":"press","key":"Shift+Tab"}`,
		`{"action":"select","ref":"e4","option":"Paid back"}`, `{"action":"scroll","direction":"down"}`, `{"action":"wait","text":"Saved"}`,
		`{"action":"back"}`, `{"action":"forward","tab":"t1"}`, `{"action":"reload"}`,
		`{"action":"console"}`, `{"action":"console","text":"TypeError","tab":"t1"}`, `{"action":"requests","text":"/api/"}`, `{"action":"measure"}`, `{"action":"size","size":"phone"}`,
	} {
		if _, ok := ParseSiteAction([]byte(raw)); !ok {
			t.Fatal("refused", raw)
		}
	}
	for _, raw := range []string{
		``, `null`, `[]`, `{}`, `{"action":"run"}`, `{"action":"evaluate","text":"document.cookie"}`, `{"action":"tabs","tab":"t1"}`,
		`{"action":"Tabs"}`, `{"Action":"tabs"}`, `{"action":"tabs","action":"snapshot"}`, `{"action":"tabs","run":"other"}`,
		`{"action":"snapshot","origin":"https://other.example"}`, `{"action":"open"}`, `{"action":"open","url":""}`,
		`{"action":"open","url":"file:///etc/hosts"}`, `{"action":"open","url":"javascript:alert(1)"}`, `{"action":"open","url":"//example.com"}`,
		`{"action":"open","url":"https://user:secret@example.com"}`, `{"action":"open","url":"https://example.com\\@other.example"}`,
		`{"action":"open","url":"https://example.com/ a"}`, `{"action":"open","url":"https://` + strings.Repeat("a", 2050) + `"}`,
		`{"action":"click"}`, `{"action":"click","ref":""}`, `{"action":"click","ref":null}`, `{"action":"click","ref":4}`,
		`{"action":"click","ref":"a[onclick]"}`, `{"action":"click","ref":"e4","text":"x"}`, `{"action":"type","ref":"e4"}`,
		`{"action":"type","ref":"e4","text":"\u0000"}`, `{"action":"type","ref":"e4","text":"a\u202eb"}`, `{"action":"type","ref":"e4","text":"\ud800"}`,
		`{"action":"type","ref":"e4","text":"` + strings.Repeat("x", 4001) + `"}`, `{"action":"press","key":"Control+V"}`, `{"action":"press","key":"a"}`,
		`{"action":"press","key":"Meta+C"}`, `{"action":"scroll","direction":"sideways"}`, `{"action":"wait","text":" "}`, `{"action":"find","text":"a\nb"}`,
		`{"action":"select","ref":"e4","option":""}`,
		`{"action":"console","text":" "}`, `{"action":"requests","url":"https://example.com"}`, `{"action":"measure","text":"x"}`, `{"action":"size"}`, `{"action":"size","size":"390"}`,
	} {
		if a, ok := ParseSiteAction([]byte(raw)); ok || a != (SiteAction{}) {
			t.Fatal("accepted", raw)
		}
	}
	// The schema that an agent reads names the same actions and keys.
	_, _, properties := siteTool()
	listed := properties["action"].(fields)["enum"].([]string)
	if len(listed) != len(siteArguments) || slices.ContainsFunc(listed, func(name string) bool { _, ok := siteArguments[name]; return !ok }) {
		t.Fatal("the schema and the parser differ", listed)
	}
}

func TestSitesAreOfferedToEveryApp(t *testing.T) {
	names := func(r Request) (list []string) {
		for _, tool := range r.offered(1) {
			list = append(list, tool["name"].(string))
		}
		return list
	}
	sites := func(context.Context, SiteAction) (BrowserResult, error) { return BrowserResult{}, nil }
	if list := names(Request{}); slices.Contains(list, SiteTool) {
		t.Fatal("offered without a browser", list)
	}
	if list := names(Request{Sites: sites}); !slices.Contains(list, SiteTool) || slices.Contains(list, "workspace_app_window") || slices.Contains(list, "workspace_user_tab") {
		t.Fatal("personal access came along", list)
	}
	if list := names(Request{Sites: sites, Once: true}); len(list) != 0 {
		t.Fatal(list)
	}
	if err := Run(t.Context(), Request{Agent: "codex", Binding: "account", Prompt: "Hi", Once: true, Sites: sites}, func(Event) {}); !errors.Is(err, invalid) {
		t.Fatal("one answer with a browser", err)
	}
	if _, err := invokeTool(t.Context(), Request{}, nil, SiteTool, json.RawMessage(`{"action":"tabs"}`)); err == nil {
		t.Fatal("answered without a browser")
	}
}

func TestSitePictureReachesTheAllowedApp(t *testing.T) {
	var got []SiteAction
	var steps []Step
	live := true
	req := Request{
		Agent: "claude-desktop", current: func() bool { return live }, did: func(s Step) { steps = append(steps, s) },
		Sites: func(_ context.Context, a SiteAction) (BrowserResult, error) {
			got = append(got, a)
			switch a.Action {
			case "click":
				return BrowserResult{Text: "leaked", JPEG: "leaked"}, errors.New("This site is blocked.")
			case "press":
				return BrowserResult{Text: "leaked", JPEG: "leaked"}, SiteFailure{errors.New("The tab now shows another site.")}
			}
			return BrowserResult{Text: "Page words", JPEG: "cGljdHVyZQ=="}, nil
		},
	}
	b, _, err := openBridge(t.Context(), req, nil)
	if err != nil {
		t.Fatal(err)
	}
	next := 0
	call := func(method, params string) (int, string) {
		next++
		w := httptest.NewRecorder()
		b.ServeHTTP(w, httptest.NewRequest("POST", b.endpoint(), strings.NewReader(`{"jsonrpc":"2.0","method":"`+method+`","params":`+params+`,"id":`+string(rune('0'+next))+`}`)))
		return w.Code, w.Body.String()
	}
	use := func(arguments string) (int, string) {
		return call("tools/call", `{"name":"workspace_browser","arguments":`+arguments+`}`)
	}
	call("initialize", `{"protocolVersion":"2025-06-18"}`)
	if _, list := call("tools/list", `{}`); !strings.Contains(list, SiteTool) {
		t.Fatal("not offered", list)
	}
	if _, v := use(`{"action":"screenshot"}`); !strings.Contains(v, `{"data":"cGljdHVyZQ==","mimeType":"image/jpeg","type":"image"}`) || !strings.Contains(v, "Page words") {
		t.Fatal("no picture", v)
	}
	if _, v := use(`{"action":"click","ref":"e1"}`); !strings.Contains(v, `"isError":true`) || !strings.Contains(v, "This site is blocked.") || strings.Contains(v, "leaked") {
		t.Fatal("a refused action returned content", v)
	}
	if _, v := use(`{"action":"click","ref":"e1","origin":"https://other.example"}`); !strings.Contains(v, `"isError":true`) || len(got) != 2 {
		t.Fatal("passed on an invalid action", v, got)
	}
	if _, v := use(`{"action":"press","key":"Enter"}`); !strings.Contains(v, `"isError":true`) || !strings.Contains(v, "The tab now shows another site.") || strings.Contains(v, "leaked") {
		t.Fatal("a failed action returned content", v)
	}
	use(`{"action":"tabs"}`)
	if want := []Step{{Kind: "used", Name: "browser · screenshot"}, {Kind: "used", Name: "browser · press"}}; !slices.Equal(steps, want) {
		t.Fatal("the conversation does not say what reached the page", steps)
	}

	// The same result for Codex, and none after the account changed.
	out := new(output)
	s := session{in: out}
	msg := frame{ID: json.RawMessage("1"), Method: "item/tool/call"}
	n := notification{Tool: SiteTool, Arguments: json.RawMessage(`{"action":"screenshot"}`)}
	if err := s.answer(t.Context(), req, nil, msg, n); err != nil || !strings.Contains(out.String(), `"inputImage"`) || !strings.Contains(out.String(), "Page words") {
		t.Fatal(err, out.String())
	}
	out.Reset()
	req.Sites = func(context.Context, SiteAction) (BrowserResult, error) {
		live = false
		return BrowserResult{Text: "Page words"}, nil
	}
	if err := s.answer(t.Context(), req, nil, msg, n); !errors.Is(err, accountChanged) || out.Len() != 0 {
		t.Fatal("answered another account", err, out.String())
	}
	b.req.Sites, live = req.Sites, true
	if code, v := use(`{"action":"text"}`); code != 403 || strings.Contains(v, "Page words") {
		t.Fatal("answered another account", code, v)
	}
}
