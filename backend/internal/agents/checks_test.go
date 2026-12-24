package agents

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestFindingsReachOnlyARunningTest(t *testing.T) {
	var got []Finding
	req := Request{Agent: "codex"}
	call := func(args string) (string, error) {
		result, err := invokeTool(t.Context(), req, nil, ReportTool, json.RawMessage(args))
		return result.Text, err
	}
	valid := `{"check":"1-A","result":"passed","finding":"Dev runs 4f2e."}`
	if _, err := call(valid); !errors.Is(err, noTest) {
		t.Fatal("took a report outside a test", err)
	}
	req.Found = func(f Finding) (string, error) {
		if f.Check == "gone" {
			return "leaked", errors.New("This check is over.")
		}
		got = append(got, f)
		return "Recorded.", nil
	}
	for _, bad := range []string{
		``, `null`, `[]`, `{}`, `{"check":"1-A","result":"passed"}`, `{"check":"","result":"passed","finding":"x"}`,
		`{"check":"1-A","result":"Passed","finding":"x"}`, `{"check":"1-A","result":"skipped","finding":"x"}`, `{"check":"1-A","result":true,"finding":"x"}`,
		`{"check":"1-A","result":"passed","finding":" \n\t "}`, `{"check":"1-A","result":"passed","finding":"\u202e\u0000"}`,
		`{"check":"1-A","result":"passed","finding":"x","environment":"Dev"}`, `{"check":"1-A","result":"failed","Result":"passed","finding":"x"}`,
	} {
		if _, err := call(bad); err == nil {
			t.Error("took", bad)
		}
	}
	if len(got) != 0 {
		t.Fatal(got)
	}
	if text, err := call(`{"check":"gone","result":"passed","finding":"x"}`); err == nil || text != "This check is over." {
		t.Fatal("a refused report looks taken", text, err)
	}
	long := strings.Repeat("ж", maxFinding+50)
	for _, args := range []string{valid, `{"check":"2-A","result":"failed","finding":"  Order 90212\nstayed\t\u202epending. "}`, `{"check":"3-A","result":"passed","finding":"` + long + `"}`} {
		if text, err := call(args); err != nil || text != "Recorded." {
			t.Fatal(args, text, err)
		}
	}
	want := []Finding{{"1-A", "Dev runs 4f2e.", true}, {"2-A", "Order 90212 stayed pending.", false}, {"3-A", strings.Repeat("ж", maxFinding-1) + "…", true}}
	if !slices.Equal(got, want) {
		t.Fatalf("%+v", got)
	}
}

func TestReportToolIsOfferedWhereItCanBeUsed(t *testing.T) {
	has := func(r Request) bool {
		return slices.ContainsFunc(r.offered(1), func(f fields) bool { return f["name"] == ReportTool })
	}
	found := func(Finding) (string, error) { return "", nil }
	// A Codex conversation keeps the tools that it began with. The others read them for each turn.
	if !has(Request{Agent: "codex"}) || !has(Request{Agent: "codex", Found: found}) || has(Request{Agent: "cursor"}) || !has(Request{Agent: "cursor", Found: found}) {
		t.Fatal("wrong offer")
	}
	if has(Request{Agent: "codex", Once: true}) {
		t.Fatal("offered for a single answer")
	}
	if err := Run(t.Context(), Request{Agent: "codex", Binding: "account", Prompt: "Hi", Once: true, Found: found}, func(Event) {}); !errors.Is(err, invalid) {
		t.Fatal("one answer with a test", err)
	}
}

type spyServices struct{ called []string }

func (s *spyServices) Call(_ context.Context, name string, _ json.RawMessage) (string, error) {
	s.called = append(s.called, name)
	return "{}", nil
}

// A check of Production gets everything that a run in Bypass has, and may only look at it.
func TestACheckOfProductionOnlyReads(t *testing.T) {
	dir := temp(t)
	if err := os.WriteFile(filepath.Join(dir, "notes.md"), []byte("Retry once."), 0600); err != nil {
		t.Fatal(err)
	}
	var log report
	req := log.request(nil)
	services, sites, personal := &spyServices{}, []string{}, 0
	req.Agent, req.Profile, req.Directories, req.Private, req.ReadOnly = "codex", temp(t), []string{dir}, []string{temp(t)}, true
	req.current = func() bool { return true }
	req.Services, req.Confirm, req.Commands = services, allowed, func() bool { return true }
	req.Found = func(Finding) (string, error) { return "Recorded.", nil }
	req.Sites = func(_ context.Context, a SiteAction) (BrowserResult, error) {
		sites = append(sites, a.Action)
		return BrowserResult{Text: "Page"}, nil
	}
	req.Browser = func(context.Context, string, []byte) (BrowserResult, error) {
		personal++
		return BrowserResult{Text: "Window"}, nil
	}
	req.Computer = func(context.Context, ComputerAction) (BrowserResult, error) {
		personal++
		return BrowserResult{Text: "Window"}, nil
	}
	req.opened = new(openedFolders)
	defer req.opened.close()
	req.Trusted = func() []TrustedFolder {
		return []TrustedFolder{{ID: "orders", Name: "orders", Place: func(context.Context) (string, error) { return dir, nil }}}
	}
	files, err := openRoots(Request{Profile: temp(t), Directories: []string{dir}})
	if err != nil {
		t.Fatal(err)
	}
	defer files.close()
	req.team.start("helper", "Read the logs")
	req.team.acts("call", "helper")
	for name, r := range map[string]Request{"the agent": req, "a subagent": req.by("call")} {
		services.called, sites = nil, nil
		refused := [][2]string{
			{"call_tool", `{"connection":"a","tool":"sql_execute","arguments":{}}`},
			{CommandTool, `{"root":0,"command":"touch made"}`},
			{"workspace_write", `{"root":0,"path":"made","text":"x","revision":"new"}`},
			{TrustedTool, `{"action":"write","folder":"orders","path":"made","text":"x","revision":"new"}`},
			{SiteTool, `{"action":"click","ref":"e1"}`}, {SiteTool, `{"action":"type","ref":"e1","text":"x"}`},
			{SiteTool, `{"action":"press","key":"Enter"}`}, {SiteTool, `{"action":"select","ref":"e1","option":"Paid"}`},
			{"a_later_tool", `{}`}, {"workspace_later", `{"root":0,"path":"notes.md"}`},
			{"workspace_user_tab", `{"action":"links"}`}, {"workspace_app_window", `{"action":"request_access"}`},
			{ComputerTool, `{"action":"request","apps":["TextEdit"],"reason":"Look"}`}, {ComputerTool, `{"action":"screenshot"}`},
		}
		for _, call := range refused {
			if _, ok := codexTool(t.Context(), r, files, call[0], json.RawMessage(call[1])); ok {
				t.Error(name, "changed something with", call)
			}
		}
		if _, err := os.Lstat(filepath.Join(dir, "made")); !os.IsNotExist(err) || len(services.called)+len(sites)+personal != 0 {
			t.Fatal(name, "reached what a check of Production must not", services.called, sites, personal, err)
		}
		for _, call := range [][2]string{
			{"list_connections", `{}`}, {"find_tools", `{}`}, {"call_read_tool", `{"connection":"a","tool":"sql_query","arguments":{}}`}, {"approval_status", `{"handle":"p"}`},
			{"workspace_list", `{"root":0,"path":"."}`}, {"workspace_read", `{"root":0,"path":"notes.md"}`},
			{TrustedTool, `{"action":"folders"}`}, {TrustedTool, `{"action":"read","folder":"orders","path":"notes.md"}`},
			{SiteTool, `{"action":"open","url":"https://example.com"}`}, {SiteTool, `{"action":"snapshot"}`}, {SiteTool, `{"action":"screenshot"}`}, {SiteTool, `{"action":"scroll","direction":"down"}`},
			{ReportTool, `{"check":"1-A","result":"passed","finding":"It is there."}`},
		} {
			if items, ok := codexTool(t.Context(), r, files, call[0], json.RawMessage(call[1])); !ok {
				t.Error(name, "cannot use", call, items)
			}
		}
		if want := []string{"list_connections", "find_tools", "call_read_tool", "approval_status"}; !slices.Equal(services.called, want) {
			t.Error(name, services.called)
		}
	}
	// Outside a check the same turn can do all of this.
	req.ReadOnly = false
	if _, ok := codexTool(t.Context(), req, files, "call_tool", json.RawMessage(`{}`)); !ok {
		t.Fatal("the limit stays after the check")
	}
}
