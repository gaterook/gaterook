package agents

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
)

// A call can take long: the developer has to decide, or a command runs. The apps give up
// sooner, each in its own way.
//
// Copilot waits three minutes for a sign of life, so a call that goes on says so.
//
// Antigravity ends every call after three minutes and Cursor after one, whatever they hear.
// Both ask for permission first and wait for that without a limit. So GateRook carries the
// call out before it gives the permission, and the call that follows only gets the result.

// reportTime is a variable only for tests.
var reportTime = 20 * time.Second

// reports tells an app that wants to know it that its call goes on. The returned function
// ends that and says whether the response has become a stream of events.
func reports(w http.ResponseWriter, r *http.Request, token json.RawMessage) func() bool {
	if len(token) == 0 || !strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		return func() bool { return false }
	}
	over, last, count := make(chan struct{}), make(chan struct{}), 0
	go func() {
		defer close(last)
		tick := time.NewTicker(reportTime)
		defer tick.Stop()
		for {
			select {
			case <-over:
				return
			case <-tick.C:
			}
			w.Header().Set("Content-Type", "text/event-stream")
			count++
			sendEvent(w, fields{"jsonrpc": "2.0", "method": "notifications/progress", "params": fields{"progressToken": token, "progress": count}})
		}
	}()
	return func() bool {
		close(over)
		<-last
		return count > 0
	}
}

func sendEvent(w http.ResponseWriter, message fields) {
	io.WriteString(w, "event: message\ndata: ")
	json.NewEncoder(w).Encode(message)
	io.WriteString(w, "\n")
	http.NewResponseController(w).Flush()
}

// lasting are the tools that can take long. Any other one gets its permission at once,
// because Antigravity asks for the next only after that and could not run them side by side.
var lasting = []string{"workspace_write", CommandTool, TrustedTool, ComputerTool, AskTool}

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
	actor := s.id
	if s.spec.id == "cursor" {
		actor = call.ToolCallID
	} else if conversation, _, ok := strings.Cut(call.ToolCallID, ":"); ok && uuid.MatchString(conversation) {
		// The ID of a call by a subagent begins with its conversation.
		actor = conversation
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
