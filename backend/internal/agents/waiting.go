package agents

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"strings"
)

// The apps give up on a call that takes long: Cursor after one minute, Antigravity after
// three, and Copilot after three as well, or after thirty while it hears of progress. The
// developer may need longer to decide, and a command to finish. All three ask for permission
// first and wait for that without a limit. So GateRook carries the call out before it gives
// the permission, and the call that follows only gets the result. Claude Code takes a longer
// limit together with the server, and Codex has none.

// lasting are the tools that can take long. Any other one gets its permission at once,
// because Antigravity asks for the next only after that and could not run them side by side.
// The browser waits for the developer only on the page of GateRook, but does one action at a time.
var lasting = []string{"workspace_write", CommandTool, ServeTool, TrustedTool, ComputerTool, SiteTool, AskTool}

// additions are what Antigravity makes its model say with a call. They never reach the tool.
var additions = []string{"toolSummary", "toolAction", "explanation", "waitForPreviousTools"}

var otherCall = errors.New("GateRook has carried out this call with other arguments, and nobody read the result. It was not carried out again. Look at what is there now before you go on.")

// earlyCall is one that GateRook has carried out before the app makes it.
type earlyCall struct {
	actor, tool string
	args        [sha256.Size]byte
	result      BrowserResult
	err         error
}

// arguments returns exactly what the app will send to the tool, or nothing if that is unclear.
func (c acpCall) arguments(app string) json.RawMessage {
	var args map[string]json.RawMessage
	switch app {
	case "copilot":
		json.Unmarshal(c.RawInput, &args)
	case "antigravity":
		json.Unmarshal(c.RawInput, &args)
		if string(c.Name) == `"call_mcp_tool"` {
			raw := args["Arguments"]
			args = nil
			json.Unmarshal(raw, &args)
			break
		}
		for _, name := range additions {
			delete(args, name)
		}
	case "cursor":
		// Cursor shows them in a block of code. It can still put the text of a file in the
		// place of "$file:<path>".
		var shown []struct{ Content struct{ Text string } }
		if json.Unmarshal(c.Content, &shown) != nil || len(shown) != 1 {
			return nil
		}
		text, begins := strings.CutPrefix(shown[0].Content.Text, "```json\n")
		text, ends := strings.CutSuffix(text, "\n```")
		if begins && ends && !strings.Contains(text, `"$file:`) {
			json.Unmarshal([]byte(text), &args)
		}
	}
	if args == nil {
		return nil
	}
	raw, err := json.Marshal(args)
	if err != nil {
		return nil
	}
	return raw
}

// early carries out a call that can take long while the app waits for the permission. It is
// false when nobody wants the call any more.
func (s *acpSession) early(ctx context.Context, call acpCall, tool string) bool {
	args := call.arguments(s.spec.id)
	if args == nil || s.bridge == nil || !slices.Contains(lasting, tool) {
		return true
	}
	actor := call.ToolCallID
	if s.spec.id == "antigravity" {
		// The ID of a call by a subagent begins with its conversation.
		actor = s.id
		if conversation, _, ok := strings.Cut(call.ToolCallID, ":"); ok && uuid.MatchString(conversation) {
			actor = conversation
		}
	}
	ctx, cancel := s.req.team.during(ctx, actor)
	defer cancel()
	result, err := s.bridge.invoke(ctx, actor, tool, args)
	if ctx.Err() != nil {
		return false
	}
	s.bridge.keep(earlyCall{actor, tool, argsKey(args), result, err})
	return true
}

func (b *turnBridge) keep(call earlyCall) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.early = append(b.early, call)
}

// fetch hands over the result of a call that was carried out early, once. A call that has
// changed since its permission is refused, because nothing may happen twice.
func (b *turnBridge) fetch(actor, tool string, args json.RawMessage) (BrowserResult, error, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	key, at, best := argsKey(args), -1, 0
	for i, c := range b.early {
		match := 0
		switch same := c.args == key; {
		case c.tool != tool:
		case same && c.actor == actor:
			match = 3
		case same:
			match = 2
		case c.actor == actor:
			match = 1
		}
		if match > 0 && match >= best {
			at, best = i, match
		}
	}
	if at < 0 {
		return BrowserResult{}, nil, false
	}
	call := b.early[at]
	b.early = slices.Delete(b.early, at, at+1)
	if best == 1 {
		return BrowserResult{Text: otherCall.Error()}, otherCall, true
	}
	return call.result, call.err, true
}
