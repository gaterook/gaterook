package agents

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
)

// maxReminders is how often a turn goes on after declined tools.
const maxReminders = 5

// ErrOwnTools ends a turn whose agent keeps to tools that GateRook declines.
var ErrOwnTools = errors.New("the agent keeps to its own tools")

// declined knows who stopped at a tool that GateRook declined. Antigravity takes that for
// the word of the developer: the agent ends its turn without an answer, and a subagent its
// work without a report. Its agent reads later that the developer canceled the subagent.
type declined struct {
	mu        sync.Mutex
	agent     bool
	subagents []string
}

// add takes the ID of the declined call. That of a subagent begins with its conversation.
func (d *declined) add(call string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if id, _, ok := strings.Cut(call, ":"); !ok || !uuid.MatchString(id) {
		d.agent = true
	} else if !slices.Contains(d.subagents, id) && len(d.subagents) < maxSubagents {
		d.subagents = append(d.subagents, id)
	}
}

// spoke tells that the agent went on by itself.
func (d *declined) spoke() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.agent = false
}

// take returns who stopped since the last time.
func (d *declined) take() (agent bool, subagents []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	agent, subagents = d.agent, d.subagents
	d.agent, d.subagents = false, nil
	return agent, subagents
}

// reminder tells the agent what stopped, and how the work goes on. It is empty when
// nothing did.
func (s *acpSession) reminder() string {
	agent, subagents := s.declined.take()
	var text string
	if agent {
		text = "GateRook declined one of your built-in tools, which ended your turn. "
	}
	if len(subagents) > 0 {
		for i, id := range subagents {
			if near := s.records.nearest(id); near != id {
				subagents[i] += " (only " + near + " can reach it)"
			}
		}
		text += "GateRook declined a built-in tool of these subagents, which stopped them: " + strings.Join(subagents, ", ") +
			". Send each of them a message to go on with the gaterook MCP tools, or do its part yourself. "
	}
	if text == "" {
		return ""
	}
	return text + "GateRook does this by itself with every built-in tool that needs a permission. The developer has neither decided nor canceled anything. " +
		"Use the gaterook MCP tools instead and go on with the request. If none of them fits, say so in your answer."
}

// nearest finds the subagent of the agent itself that this one works for. Antigravity
// confirms a message to any other one, and loses it.
func (r *antigravityRecords) nearest(conversation string) string {
	if r == nil {
		return conversation
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for range maxSubagents {
		parent := r.known[conversation].parent
		if parent == "" || parent == r.main {
			break
		}
		conversation = parent
	}
	return conversation
}

// converse sends a message and waits until the turn is over. An agent that stopped at a
// declined tool hears why, and goes on.
func (s *acpSession) converse(ctx context.Context, message []fields) error {
	for range maxReminders + 1 {
		var result struct{ StopReason string }
		if err := s.call(ctx, "session/prompt", fields{"sessionId": s.id, "prompt": message}, &result); err != nil {
			return err
		}
		if result.StopReason != "end_turn" || !s.req.current() {
			return protocolError
		}
		reminder := s.reminder()
		if reminder == "" {
			return nil
		}
		message = acpPrompt(reminder, nil)
	}
	return ErrOwnTools
}
