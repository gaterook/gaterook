package agents

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// Subagent is a helper that the agent started and what it did. The agent's own
// name for it stays in this package.
type Subagent struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	// State is working, finished, failed or stopped.
	State string `json:"state"`
	// Steps holds the latest ones and Count all of them.
	Steps   []Step    `json:"steps,omitempty"`
	Count   int       `json:"count,omitempty"`
	Answer  string    `json:"answer,omitempty"`
	Started time.Time `json:"started"`
	Ended   time.Time `json:"ended,omitzero"`
}

const (
	maxSubagents      = 200
	maxSubagentSteps  = 25
	maxSubagentTitle  = 120
	maxSubagentAnswer = 2000
	// The tool calls of one turn, with those of its subagents.
	maxCalls = 1 << 16
)

// team keeps the subagents of one turn by the agent's own handles. The steps of
// a nil team belong to the main agent.
type team struct {
	mu      sync.Mutex
	emit    func(Event)
	members map[string]*member
	// A tool call, a session or a helper inside a workflow acts for a member.
	actors map[string]string
	open   []openCall
	// Closed and replaced with every announced call.
	news chan struct{}
}

type member struct {
	Subagent
	// The latest message, from an agent that sends it in pieces.
	message, words string
	// Closed when its work fails or is stopped.
	gone chan struct{}
}

// openCall is a tool call that an agent has announced and that isn't over.
type openCall struct {
	id, tool string
	args     [sha256.Size]byte
	taken    bool
}

func newTeam(emit func(Event)) *team {
	return &team{emit: emit, members: map[string]*member{}, actors: map[string]string{}, news: make(chan struct{})}
}

// start adds a subagent, or puts one back to work that has already answered.
func (t *team) start(handle, title string) {
	if t == nil || handle == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.members[handle]
	if m == nil {
		if len(t.members) >= maxSubagents {
			return
		}
		if title = clip(strings.Join(strings.Fields(title), " "), maxSubagentTitle); title == "" {
			title = "A task"
		}
		m = &member{Subagent: Subagent{ID: rand.Text(), Title: title, Started: time.Now().UTC()}}
		t.members[handle] = m
	}
	t.resume(m)
}

// goesOn notes that a subagent does more: what it said so far isn't its answer,
// and one that had ended works again.
func (t *team) goesOn(actor string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.member(actor); m != nil {
		t.resume(m)
	}
}

func (t *team) resume(m *member) {
	m.words = ""
	if m.gone == nil {
		m.gone = make(chan struct{})
	}
	if m.State != "working" {
		m.State, m.Answer, m.Ended = "working", "", time.Time{}
		t.tell(m)
	}
}

// says keeps the latest message of a subagent, which is its answer when it ends.
func (t *team) says(actor, message, text string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.member(actor)
	if m == nil {
		return
	}
	if message != m.message {
		m.message, m.words = message, ""
	}
	m.words += text[:min(len(text), max(0, maxSubagentAnswer*utf8.UTFMax-len(m.words)))]
}

// did adds a step to the subagent that acted. It reports false when the main
// agent did.
func (t *team) did(actor string, step Step) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.member(actor)
	if m == nil {
		return false
	}
	if slices.Contains(m.Steps, step) {
		return true
	}
	if len(m.Steps) == maxSubagentSteps {
		m.Steps = slices.Delete(m.Steps, 0, 1)
	}
	m.Steps = append(m.Steps, step)
	m.Count++
	t.tell(m)
	return true
}

// end records how a subagent's work ended. Only the first report counts.
func (t *team) end(handle, state, answer string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.members[handle]; m != nil && m.State == "working" {
		t.close(m, state, answer)
	}
}

func (t *team) close(m *member, state, answer string) {
	m.State, m.Answer, m.Ended = state, clip(cmp.Or(answer, m.words), maxSubagentAnswer), time.Now().UTC()
	if state != "finished" {
		close(m.gone)
		m.gone = nil
	}
	t.tell(m)
}

// finish ends the subagents of a completed turn whose end wasn't reported.
func (t *team) finish() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, m := range t.members {
		if m.State == "working" {
			t.close(m, "finished", "")
		}
	}
}

// works reports whether a subagent is at work: the given one, or any of them.
func (t *team) works(handle string) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for name, m := range t.members {
		if m.State == "working" && (handle == "" || handle == name) {
			return true
		}
	}
	return false
}

// during ends a context when the subagent that acts fails or is stopped. The app does not
// always withdraw what that one still asks for.
func (t *team) during(ctx context.Context, actor string) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	if t == nil {
		return ctx, cancel
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.member(actor); m != nil && m.gone != nil {
		go func(gone chan struct{}) {
			select {
			case <-gone:
				cancel()
			case <-ctx.Done():
			}
		}(m.gone)
	}
	return ctx, cancel
}

// acts binds a tool call, a session or a helper inside a workflow to who acts.
func (t *team) acts(actor, handle string) {
	if t == nil || actor == "" || handle == "" || actor == handle {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.actors) < maxCalls {
		t.actors[actor] = handle
	}
}

// title names the subagent that acts. It is empty for the main agent.
func (t *team) title(actor string) string {
	if t == nil {
		return ""
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.member(actor); m != nil {
		return m.Title
	}
	return ""
}

// opens notes a tool call that an agent announces.
func (t *team) opens(id, tool string, args []byte) {
	if t == nil || id == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	i := slices.IndexFunc(t.open, func(c openCall) bool { return c.id == id })
	if i < 0 {
		if len(t.open) >= maxCalls {
			return
		}
		i, t.open = len(t.open), append(t.open, openCall{id: id})
	}
	t.open[i].tool, t.open[i].args = tool, argsKey(args)
	close(t.news)
	t.news = make(chan struct{})
}

// await gives an agent a moment to announce a call that has already reached the
// tool channel. An agent that asks for no permission can be faster there.
func (t *team) await(ctx context.Context, id string) {
	if t == nil || id == "" {
		return
	}
	ctx, stop := context.WithTimeout(ctx, time.Second)
	defer stop()
	for ctx.Err() == nil {
		t.mu.Lock()
		known, news := slices.ContainsFunc(t.open, func(c openCall) bool { return c.id == id }), t.news
		t.mu.Unlock()
		if known {
			return
		}
		select {
		case <-news:
		case <-ctx.Done():
		}
	}
}

func (t *team) closes(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.open = slices.DeleteFunc(t.open, func(c openCall) bool { return c.id == id })
}

// caller names the announced call that now reaches a tool channel which doesn't
// say so: the first one with these arguments, or the only one of this tool.
func (t *team) caller(tool string, args []byte) string {
	if t == nil {
		return ""
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	key, only, others := argsKey(args), -1, 0
	for i, c := range t.open {
		if c.taken || c.tool != tool {
			continue
		}
		if c.args == key {
			t.open[i].taken = true
			return c.id
		}
		only = i
		others++
	}
	if others != 1 {
		return ""
	}
	t.open[only].taken = true
	return t.open[only].id
}

// argsKey is the same for equal arguments in any order.
func argsKey(args []byte) [sha256.Size]byte {
	var v any
	json.Unmarshal(args, &v)
	b, _ := json.Marshal(v)
	return sha256.Sum256(b)
}

// member finds the subagent behind a tool call, a session, a helper or a handle.
func (t *team) member(actor string) *member {
	for range 3 {
		if m := t.members[actor]; m != nil {
			return m
		}
		actor = t.actors[actor]
	}
	return nil
}

// handle returns the agent's own name of a subagent that still works.
func (t *team) handle(id string) (string, bool) {
	if t == nil {
		return "", false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for handle, m := range t.members {
		if m.ID == id && m.State == "working" {
			return handle, true
		}
	}
	return "", false
}

// The lock is held while the event goes out, so that its receiver reads the
// states of a subagent in their order.
func (t *team) tell(m *member) {
	now := m.Subagent
	now.Steps = slices.Clone(m.Steps)
	t.emit(Event{Kind: "subagent", Subagent: &now})
}

// by returns the request as one tool call or subagent makes it. What it does
// and asks belongs to that subagent, or to the main agent if there is none.
func (r Request) by(actor string) Request {
	main, ask, confirm, computer, members := r.did, r.Ask, r.Confirm, r.Computer, r.team
	r.did = func(s Step) {
		if !members.did(actor, s) && main != nil {
			main(s)
		}
	}
	if ask != nil {
		r.Ask = func(ctx context.Context, questions []Question) (map[string]string, error) {
			questions = slices.Clone(questions)
			for i := range questions {
				questions[i].By = members.title(actor)
			}
			return ask(ctx, questions)
		}
	}
	if confirm != nil {
		r.Confirm = func(ctx context.Context, e Edit) bool {
			e.By = members.title(actor)
			return confirm(ctx, e)
		}
	}
	if computer != nil {
		r.Computer = func(ctx context.Context, a ComputerAction) (BrowserResult, error) {
			a.By = members.title(actor)
			return computer(ctx, a)
		}
	}
	return r
}

// stopper lets the person end one subagent while the main agent goes on. The
// given function names it in the agent's own protocol.
func (r Request) stopper(stop func(handle string) error) func(string) error {
	return func(id string) error {
		handle, ok := r.team.handle(id)
		if !ok {
			return invalid
		}
		return stop(handle)
	}
}

// shared lets callers who wait at the same time use one check. Each of them gets
// the result of a check that began after it asked.
func shared(check func() bool) func() bool {
	type round struct {
		done chan struct{}
		ok   bool
	}
	var mu sync.Mutex
	var next *round
	running := make(chan struct{}, 1)
	return func() bool {
		mu.Lock()
		if r := next; r != nil {
			mu.Unlock()
			<-r.done
			return r.ok
		}
		r := &round{done: make(chan struct{})}
		next = r
		mu.Unlock()
		running <- struct{}{}
		defer func() { <-running }()
		mu.Lock()
		next = nil
		mu.Unlock()
		defer close(r.done)
		r.ok = check()
		return r.ok
	}
}

// clip keeps the start of a text that an agent reports.
func clip(text string, limit int) string {
	text = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, strings.ToValidUTF8(text, "")))
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return strings.TrimSpace(string([]rune(text)[:limit-1])) + "…"
}
