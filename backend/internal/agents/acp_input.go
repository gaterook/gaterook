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
		SessionID, ToolCallID, Title, Mode, Message string
		ToolCall                                    struct{ Kind, Title, ToolCallID string }
		Options                                     []struct{ Kind, OptionID string }
		Questions                                   []struct {
			ID, Prompt string
			Options    []struct{ ID, Label string }
		}
		RequestedSchema struct {
			Type       string
			Properties map[string]struct {
				Type, Title, Description, Format string
				Enum                             []string
			}
		}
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
	questions := []Question{}
	choices := map[string]map[string]string{}
	switch {
	case method == "cursor/ask_question" && s.spec.id == "cursor":
		if len(p.Questions) == 0 || len(p.Questions) > 12 {
			return nil, protocolError
		}
		for _, q := range p.Questions {
			if q.ID == "" || len(q.ID) > 128 || len(q.Prompt) > 4000 || q.Prompt == "" || len(q.Options) > 16 || choices[q.ID] != nil {
				return nil, protocolError
			}
			choices[q.ID] = map[string]string{}
			item := Question{ID: q.ID, Title: q.Prompt, Options: []string{}}
			for _, opt := range q.Options {
				if opt.ID == "" || len(opt.ID) > 128 || len(opt.Label) > 800 || choices[q.ID][opt.Label] != "" {
					return nil, protocolError
				}
				choices[q.ID][opt.Label] = opt.ID
				item.Options = append(item.Options, opt.Label)
			}
			questions = append(questions, item)
		}
	case method == "elicitation/create" && s.spec.id == "copilot":
		if p.Mode != "form" || p.RequestedSchema.Type != "object" || len(p.RequestedSchema.Properties) == 0 || len(p.RequestedSchema.Properties) > 12 {
			return fields{"action": "decline"}, nil
		}
		for id, q := range p.RequestedSchema.Properties {
			if id == "" || len(id) > 128 || q.Type != "string" || q.Format != "" || len(q.Enum) > 16 {
				return fields{"action": "decline"}, nil
			}
			title := strings.TrimSpace(strings.Join([]string{p.Message, q.Title, q.Description}, "\n"))
			if title == "" || len(title) > 4000 {
				return fields{"action": "decline"}, nil
			}
			for _, o := range q.Enum {
				if len(o) > 800 {
					return fields{"action": "decline"}, nil
				}
			}
			questions = append(questions, Question{ID: id, Title: title, Options: q.Enum})
		}
	default:
		return nil, nil
	}
	if !s.req.current() {
		return nil, accountChanged
	}
	answers, err := s.req.by(cmp.Or(p.ToolCallID, p.SessionID)).Ask(ctx, questions)
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil || !s.req.current() {
		return nil, accountChanged
	}
	if method == "elicitation/create" {
		for _, q := range questions {
			if len(q.Options) > 0 && !slices.Contains(q.Options, answers[q.ID]) {
				return fields{"action": "decline"}, nil
			}
		}
		return fields{"action": "accept", "content": answers}, nil
	}
	chosen := []fields{}
	for _, q := range questions {
		value := choices[q.ID][answers[q.ID]]
		if value == "" {
			return fields{"outcome": fields{"outcome": "skipped", "reason": "Developer response: " + answers[q.ID]}}, nil
		}
		chosen = append(chosen, fields{"questionId": q.ID, "selectedOptionIds": []string{value}})
	}
	return fields{"outcome": fields{"outcome": "answered", "answers": chosen}}, nil
}
