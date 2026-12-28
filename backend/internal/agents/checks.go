package agents

import (
	"encoding/json"
	"errors"
	"slices"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// ReportTool says how one check of a test ended. A Codex conversation is offered it from
// the start, because it keeps the tools that it began with. A report counts only while a
// test runs that the developer started.
const ReportTool = "workspace_report"

// Finding is what the agent saw in one check of a test.
type Finding struct {
	Check, Text string
	Passed      bool
}

// A finding stands in one line below its check.
const maxFinding = 300

var (
	noTest    = errors.New("No test of the developer is running here. Nothing was recorded.")
	badReport = errors.New("Check the arguments: check is an ID from the developer's message, result is passed or failed, and finding says what you saw. Nothing was recorded.")
	readsOnly = errors.New("This is a check of Production, and it only reads. Nothing was done. Report what you can find out without this call.")
	noEdits   = errors.New("A test changes no files. Nothing was written. Report what you saw.")
)

func reportTool(add func(name, desc string, props fields, required ...string)) {
	text := fields{"type": "string"}
	add(ReportTool, "Report how one check of a test ended. Use it only while you carry out a test that the developer started, whose message gives every check an ID. "+
		"Report each check once, as soon as you know its result, and never one that you did not carry out. "+
		"finding says in one line what you saw, for a failed check what happened instead.",
		fields{"check": text, "result": fields{"type": "string", "enum": []string{"passed", "failed"}}, "finding": fields{"type": "string", "minLength": 1, "maxLength": maxFinding}},
		"check", "result", "finding")
}

// passFinding hands what the agent saw to its run. The developer reads it as plain text,
// so it has one line and no characters that could disguise it.
func passFinding(req Request, args json.RawMessage) (string, error) {
	var p struct{ Check, Result, Finding string }
	if req.Found == nil {
		return "", noTest
	}
	if ipc.Decode(args, &p) != nil || p.Check == "" || p.Result != "passed" && p.Result != "failed" {
		return "", badReport
	}
	finding := OneLine(p.Finding, maxFinding)
	if finding == "" {
		return "", badReport
	}
	return req.Found(Finding{Check: p.Check, Text: finding, Passed: p.Result == "passed"})
}

// reads tells whether a call only looks at something. A turn that is ReadOnly gets nothing
// else, so a tool that is missing here is refused.
func reads(tool string, args json.RawMessage) bool {
	switch tool {
	case "list_connections", "find_tools", "call_read_tool", "approval_status", "approval_card", "workspace_list", "workspace_read", ReportTool, AskTool:
		return true
	case TrustedTool:
		var p struct{ Action string }
		return json.Unmarshal(args, &p) == nil && slices.Contains([]string{"folders", "list", "read"}, p.Action)
	case MemoryTool:
		var p struct{ Action string }
		return json.Unmarshal(args, &p) == nil && (p.Action == "search" || p.Action == "read")
	case SiteTool:
		// The browser refuses an action with other arguments than its own.
		a, ok := ParseSiteAction(args)
		return !ok || slices.Contains([]string{"tabs", "open", "snapshot", "find", "text", "screenshot", "console", "requests", "measure", "size", "scroll", "wait", "back", "forward", "reload"}, a.Action)
	}
	return false
}
