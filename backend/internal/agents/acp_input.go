package agents

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"strings"
)

// acpCall is a tool call for which an app asks permission.
type acpCall struct {
	Kind, Title, ToolCallID string
	// Only Antigravity names the tool here. Another app can write anything.
	Name, RawInput, Content json.RawMessage
	// What the app called this in its report of the call.
	reported string
}

// uses tells whether the call goes to this tool of GateRook, in the words of the app.
func (c acpCall) uses(app, tool string) bool {
	if app == "antigravity" && string(c.Name) == `"call_mcp_tool"` {
		// From 1.6 on, Antigravity reaches the tools of every server through this one
		// and calls it a command. What it calls stands in its input alone.
		var input map[string]json.RawMessage
		var server, name string
		return json.Unmarshal(c.RawInput, &input) == nil && json.Unmarshal(input["ServerName"], &server) == nil && json.Unmarshal(input["ToolName"], &name) == nil &&
			server == "gaterook" && name == tool
	}
	if app == "copilot" {
		// Copilot asks with the name of the tool alone. Its report has that of the server too.
		return c.Kind == "other" && c.Title == tool && c.reported == "gaterook-"+tool
	}
	// Cursor's title is the name of the tool with its server, then the tool.
	return c.Kind == "other" && slices.Contains([]string{"gaterook-" + tool + ": " + tool, "mcp__gaterook__" + tool, "gaterook/" + tool, "gaterook: " + tool, "gaterook." + tool, "gaterook__" + tool, "Run mcp_gaterook_" + tool}, c.Title)
}

// ACP file and terminal callbacks are not advertised. An MCP permission is
// distinct from a file edit or a GRAI decision: those are checked by the
// registered tool itself, even when the IDE has already granted permission.
func (s *acpSession) request(ctx context.Context, method string, raw []byte) (fields, error) {
	var p struct {
		SessionID, ToolCallID string
		ToolCall              acpCall
		Options               []struct{ Kind, OptionID string }
	}
	if json.Unmarshal(raw, &p) != nil {
		return nil, protocolError
	}
	// Cursor's own requests name no session. Its process serves only this one.
	nameless := p.SessionID == "" && strings.HasPrefix(method, "cursor/")
	if !nameless && !s.knows(p.SessionID) {
		return nil, protocolError
	}
	cancel := fields{"outcome": fields{"outcome": "cancelled"}}
	if method == "session/request_permission" {
		// Never authorize a command or a provider-native path operation. Accept
		// a single request only for a named tool of this isolated MCP server.
		tool := ""
		p.ToolCall.reported = s.req.team.reported(p.ToolCall.ToolCallID)
		for _, offered := range s.req.offered(len(s.req.Directories)) {
			if name := offered["name"].(string); p.ToolCall.uses(s.spec.id, name) {
				tool = name
			}
		}
		if p.ToolCall.ToolCallID == "" || tool == "" || s.req.current == nil || !s.req.current() {
			if s.spec.id == "antigravity" && !s.req.Once {
				s.declined.add(p.ToolCall.ToolCallID)
			}
			return cancel, nil
		}
		if !s.early(ctx, p.ToolCall, tool) || !s.req.current() {
			return cancel, nil
		}
		for _, o := range p.Options {
			if o.Kind == "allow_once" && o.OptionID != "" {
				return fields{"outcome": fields{"outcome": "selected", "optionId": o.OptionID}}, nil
			}
		}
		return cancel, nil
	}
	if s.req.Ask == nil || s.req.current == nil {
		return nil, nil
	}
	actor := cmp.Or(p.ToolCallID, p.SessionID)
	switch {
	case method == "cursor/ask_question" && s.spec.id == "cursor":
		return s.askCursor(ctx, actor, raw)
	case method == "elicitation/create" && (s.spec.id == "copilot" || s.spec.id == "antigravity"):
		return s.askForm(ctx, actor, raw)
	}
	return nil, nil
}
