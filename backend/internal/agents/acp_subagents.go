package agents

import (
	"cmp"
	"context"
	"encoding/json"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"time"
)

// acpUpdate is one report about an agent's work. ACP doesn't describe
// subagents, so each app adds fields of its own.
type acpUpdate struct {
	SessionUpdate, ToolCallID, MessageID string
	Title, Name, Status                  string
	Content, Entries, RawInput           json.RawMessage
	Used, Size                           int64
	// Cursor gives each subagent a session.
	SubagentSessionID, Task, State string
	Meta                           struct {
		Copilot struct{ AgentID string } `json:"github.com/copilot"`
		Cursor  struct{ AgentID, ToolCallID string }
	} `json:"_meta"`
}

func (u acpUpdate) text() string {
	var c struct{ Type, Text string }
	if json.Unmarshal(u.Content, &c) != nil || c.Type != "text" {
		return ""
	}
	return c.Text
}

// result is what a finished tool call returned.
func (u acpUpdate) result() string {
	var parts []struct{ Content struct{ Text string } }
	json.Unmarshal(u.Content, &parts)
	texts := make([]string, len(parts))
	for i, p := range parts {
		texts[i] = p.Content.Text
	}
	return strings.Join(texts, "\n")
}

// follow notes what an update tells about subagents. It reports whether the
// update is about one of them and so has no place in the conversation.
func (s *acpSession) follow(session string, u acpUpdate) bool {
	team := s.req.team
	if u.SessionUpdate == "usage_update" && team.works("") {
		// Only Cursor says whose context this is.
		return true
	}
	switch s.spec.id {
	case "cursor":
		s.followCursor(session, u)
		return session != s.id
	case "copilot":
		s.followCopilot(u.Meta.Copilot.AgentID, u)
		return u.Meta.Copilot.AgentID != ""
	case "antigravity":
		if id, _, ok := strings.Cut(u.ToolCallID, ":"); ok && u.SessionUpdate == "tool_call" {
			s.records.acts(id)
		}
		if u.Name != "invoke_subagent" {
			break
		}
		if u.SessionUpdate == "tool_call" {
			var call struct{ Role string }
			json.Unmarshal(u.RawInput, &call)
			team.start(u.ToolCallID, call.Role)
		} else if u.Status == "failed" {
			team.end(u.ToolCallID, "failed", u.result())
		}
	}
	return false
}

var cursorStates = map[string]string{"completed": "finished", "failed": "failed", "cancelled": "stopped", "disconnected": "stopped"}

// Cursor opens a session for every run of a subagent, inside that of the agent
// which started it. Its tool channel doesn't say which of them calls.
func (s *acpSession) followCursor(session string, u acpUpdate) {
	team, handle := s.req.team, cmp.Or(u.Meta.Cursor.AgentID, u.SubagentSessionID)
	switch u.SessionUpdate {
	case "subagent_spawned":
		if !acpSessionID.MatchString(u.SubagentSessionID) {
			return
		}
		s.children.Store(u.SubagentSessionID, true)
		team.acts(u.SubagentSessionID, handle)
		// The task itself is only the first line of what the subagent is told.
		team.start(handle, cmp.Or(s.tasks[u.Meta.Cursor.ToolCallID], u.Task, u.Name))
	case "subagent_state_update":
		if state := cursorStates[u.State]; state != "" {
			team.end(handle, state, "")
		}
	case "agent_message_chunk":
		team.says(session, u.MessageID, u.text())
	case "tool_call", "tool_call_update":
		if u.Status == "completed" || u.Status == "failed" {
			team.closes(u.ToolCallID)
			return
		}
		team.acts(u.ToolCallID, session)
		if u.SessionUpdate == "tool_call" {
			team.goesOn(session)
		}
		var call struct {
			ToolName, Description string
			Own                   string `json:"_toolName"`
			Args                  json.RawMessage
		}
		if json.Unmarshal(u.RawInput, &call) != nil {
			return
		}
		if call.Own == "task" && len(s.tasks) < maxSubagents {
			s.tasks[u.ToolCallID] = call.Description
		}
		if call.ToolName != "" {
			team.opens(u.ToolCallID, call.ToolName, call.Args)
		}
	}
}

type acpTodo struct{ ID, Content, Status string }

// told takes the requests with which Cursor only reports something. They wait
// for no decision.
func (s *acpSession) told(method string, raw []byte) bool {
	var p struct {
		SessionID, ToolCallID string
		Merge                 bool
		Todos                 []acpTodo
	}
	if s.spec.id != "cursor" || json.Unmarshal(raw, &p) != nil || p.SessionID != "" && !s.knows(p.SessionID) {
		return false
	}
	switch method {
	case "cursor/task":
		return true
	case "cursor/update_todos":
		if s.req.team.title(p.ToolCallID) != "" {
			// A subagent's own list.
			return true
		}
		if !p.Merge {
			s.todos = nil
		}
		for _, todo := range p.Todos {
			i := slices.IndexFunc(s.todos, func(t acpTodo) bool { return t.ID == todo.ID })
			if i < 0 {
				s.todos = append(s.todos, todo)
				continue
			}
			s.todos[i].Content = cmp.Or(todo.Content, s.todos[i].Content)
			s.todos[i].Status = cmp.Or(todo.Status, s.todos[i].Status)
		}
		s.todos = s.todos[:min(len(s.todos), 200)]
		steps := make([]PlanStep, len(s.todos))
		for i, todo := range s.todos {
			steps[i] = PlanStep{todo.Content, todo.Status}
		}
		s.emit(Event{Kind: "plan", Plan: planSteps(steps)})
		return true
	}
	return false
}

// Copilot starts a subagent with a tool call and signs with the subagent's ID
// what that one does. Where it reports the end in an event of its own, the
// result of the call may only say that the work has begun.
func (s *acpSession) followCopilot(agent string, u acpUpdate) {
	team := s.req.team
	switch u.SessionUpdate {
	case "agent_message_chunk":
		team.says(agent, u.MessageID, u.text())
	case "tool_call":
		team.acts(u.ToolCallID, agent)
		team.opens(u.ToolCallID, u.Title, u.RawInput)
		team.goesOn(agent)
		var task struct {
			Kind         string `json:"agent_type"`
			Prompt, Mode string
		}
		if json.Unmarshal(u.RawInput, &task) == nil && task.Kind != "" && task.Prompt != "" {
			team.start(u.ToolCallID, u.Title)
			s.apart[u.ToolCallID] = task.Mode == "background"
		}
	case "tool_call_update":
		if u.Status == "completed" || u.Status == "failed" {
			team.closes(u.ToolCallID)
		}
		if u.Status == "failed" {
			team.end(u.ToolCallID, "failed", u.result())
		} else if u.Status == "completed" && !s.apart[u.ToolCallID] {
			team.end(u.ToolCallID, "finished", u.result())
		}
	}
}

var copilotEvents = []string{"subagent.started", "subagent.completed", "subagent.failed"}

func (s *acpSession) copilotEvent(raw []byte) {
	var e struct {
		SessionID, Type, AgentID string
		Data                     struct {
			ToolCallID, AgentDescription, AgentDisplayName, Error string
			Cancelled                                             bool
		}
	}
	if json.Unmarshal(raw, &e) != nil || e.SessionID != s.id {
		return
	}
	team, call := s.req.team, e.Data.ToolCallID
	switch e.Type {
	case "subagent.started":
		s.apart[call] = true
		team.start(call, cmp.Or(e.Data.AgentDescription, e.Data.AgentDisplayName))
		team.acts(e.AgentID, call)
	case "subagent.completed":
		if e.Data.Cancelled {
			team.end(call, "stopped", "")
		} else {
			team.end(call, "finished", "")
		}
	case "subagent.failed":
		team.end(call, "failed", e.Data.Error)
	}
}

// antigravityRecords adds what Antigravity's protocol leaves out: which call
// started a conversation, and when and how that one ended. The app writes both
// to its own profile, which belongs to GateRook. A nil value knows nothing.
type antigravityRecords struct {
	team *team
	main string
	root *os.Root
	mu   sync.Mutex
	// The subagents by conversation, those of earlier turns, and the messages
	// that need no reading any more.
	known     map[string]antigravityChild
	old, read map[string]bool
}

type antigravityChild struct{ handle, parent string }

type antigravityMessage struct {
	Recipient, Sender, Content string
	Timestamp                  time.Time
	RenderDetails              struct{ MessageTitle string }
	SourceMetadata             struct {
		ConversationID string
		Tool           struct {
			ToolCall struct{ ID, Name, ArgumentsJSON string }
		}
	}
}

// openRecords is called before the turn starts, so that what is there belongs
// to earlier ones.
func openRecords(profile, conversation string, team *team) (*antigravityRecords, error) {
	root, err := os.OpenRoot(profile)
	if err != nil {
		return nil, unavailable
	}
	r := &antigravityRecords{team: team, main: conversation, root: root, known: map[string]antigravityChild{}, old: map[string]bool{}, read: map[string]bool{}}
	for _, id := range r.list(conversation, "subagents") {
		r.old[id] = true
	}
	for _, id := range r.list(conversation, "messages") {
		r.read[id] = true
	}
	return r, nil
}

// watch looks for answers as long as subagents work. The returned function
// reads the last ones.
func (r *antigravityRecords) watch(ctx context.Context) func() {
	ctx, stop := context.WithCancel(ctx)
	var watching sync.WaitGroup
	watching.Go(func() {
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if r.team.works("") {
					r.scan()
				}
			}
		}
	})
	return func() {
		stop()
		watching.Wait()
		r.scan()
		r.root.Close()
	}
}

func recordPath(conversation, kind, id string) string {
	return path.Join(".gemini/antigravity-cli/brain", conversation, ".system_generated", kind, id)
}

// list names the subagents or the messages of a conversation.
func (r *antigravityRecords) list(conversation, kind string) []string {
	if !uuid.MatchString(conversation) {
		return nil
	}
	dir, err := r.root.Open(recordPath(conversation, kind, ""))
	if err != nil {
		return nil
	}
	defer dir.Close()
	files, _ := dir.Readdirnames(maxCalls)
	ids := []string{}
	for _, name := range files {
		if id, ok := strings.CutSuffix(name, ".json"); ok && uuid.MatchString(id) {
			ids = append(ids, id)
		}
	}
	return ids
}

func (r *antigravityRecords) load(conversation, kind, id string, record any) bool {
	name := recordPath(conversation, kind, id) + ".json"
	if st, err := r.root.Lstat(name); err != nil || !st.Mode().IsRegular() || st.Size() > 4<<20 {
		return false
	}
	b, err := r.root.ReadFile(name)
	return err == nil && json.Unmarshal(b, record) == nil
}

// link finds the call that started a conversation. The first message in it
// comes from that call and hands over the work.
func (r *antigravityRecords) link(conversation string) (role string) {
	if conversation == r.main || r.known[conversation].handle != "" {
		return ""
	}
	for _, id := range r.list(conversation, "messages") {
		var m antigravityMessage
		if !r.load(conversation, "messages", id, &m) || m.SourceMetadata.Tool.ToolCall.Name != "invoke_subagent" || m.Recipient != conversation {
			continue
		}
		call, parent := m.SourceMetadata.Tool.ToolCall, m.SourceMetadata.ConversationID
		child := antigravityChild{call.ID, parent}
		if r.old[conversation] {
			// The call belongs to an earlier turn.
			child.handle = conversation
		} else if parent != r.main {
			child.handle = parent + ":" + call.ID
		}
		r.known[conversation] = child
		r.team.acts(conversation, child.handle)
		var args struct{ Role string }
		json.Unmarshal([]byte(call.ArgumentsJSON), &args)
		return args.Role
	}
	return ""
}

// acts notes that a subagent makes a tool call. What it said before is read
// first, or that would end it.
func (r *antigravityRecords) acts(conversation string) {
	if r == nil {
		return
	}
	r.scan()
	r.mu.Lock()
	defer r.mu.Unlock()
	role := r.link(conversation)
	r.team.start(r.known[conversation].handle, role)
}

// scan reads what is new since the last time.
func (r *antigravityRecords) scan() {
	r.mu.Lock()
	defer r.mu.Unlock()
	var news []antigravityMessage
	conversations := []string{r.main}
	for i := 0; i < len(conversations); i++ {
		for _, child := range r.list(conversations[i], "subagents") {
			if r.old[child] && r.known[child].handle == "" {
				continue
			}
			if r.link(child); !slices.Contains(conversations, child) {
				conversations = append(conversations, child)
			}
		}
		for _, id := range r.list(conversations[i], "messages") {
			var m antigravityMessage
			// A message that can't be read yet is still being written.
			if !r.read[id] && r.load(conversations[i], "messages", id, &m) {
				r.read[id] = true
				news = append(news, m)
			}
		}
	}
	slices.SortFunc(news, func(a, b antigravityMessage) int { return a.Timestamp.Compare(b.Timestamp) })
	for _, m := range news {
		child := r.known[m.SourceMetadata.ConversationID]
		if child.handle == "" || child.parent != m.Recipient {
			continue
		}
		if state, answer := m.end(); state != "" {
			r.team.goesOn(child.handle)
			r.team.end(child.handle, state, answer)
		}
	}
	for conversation, child := range r.known {
		var record struct{ State string }
		if r.team.works(child.handle) && r.load(child.parent, "subagents", conversation, &record) && record.State == "SUBAGENT_STATE_KILLED" {
			r.team.end(child.handle, "stopped", "")
		}
	}
}

// end reads a message to the agent that started a subagent. It is the answer,
// or a note of the app about a subagent that failed or ended without one.
func (m antigravityMessage) end() (state, answer string) {
	if m.Sender != "system" {
		return "finished", m.Content
	}
	if strings.HasPrefix(m.RenderDetails.MessageTitle, "Error from ") {
		_, reason, _ := strings.Cut(m.Content, " execution: ")
		return "failed", cmp.Or(reason, m.Content)
	}
	if strings.HasPrefix(m.Content, "Subagent "+m.SourceMetadata.ConversationID+" has gone idle") {
		_, answer, _ = strings.Cut(m.Content, " most recent response: ")
		return "finished", answer
	}
	return "", ""
}
