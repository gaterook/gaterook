package agents

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"strings"
)

// ACP file and terminal callbacks are not advertised. An MCP permission is
// distinct from a file edit or a GRAI decision: those are checked by the
// registered tool itself, even when the IDE has already granted permission.
func (s *acpSession) request(ctx context.Context, method string, raw []byte) (fields, error) {
	var p struct {
		SessionID, ToolCallID string
		ToolCall              struct{ Kind, Title, ToolCallID string }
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
		if p.ToolCall.Kind != "other" || p.ToolCall.ToolCallID == "" {
			return cancel, nil
		}
		known := false
		for _, entry := range s.req.offered(len(s.req.Directories)) {
			name := entry["name"].(string)
			// Cursor's title is the name of the tool with its server, then the tool.
			cursor := "gaterook-" + name + ": " + name
			if slices.Contains([]string{cursor, "mcp__gaterook__" + name, "gaterook/" + name, "gaterook: " + name, "gaterook." + name, "gaterook__" + name, "Run mcp_gaterook_" + name}, p.ToolCall.Title) {
				known = true
				break
			}
		}
		if !known || s.req.current == nil || !s.req.current() {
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
