package workspace

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"iter"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/grai"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

type checkout struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Base   string `json:"base"`
	Branch string `json:"branch"`
	Direct bool   `json:"direct"`
	Merged bool   `json:"merged"`
	// The branch that received the work.
	Into string `json:"into,omitempty"`
	// The number of the pull request that this run opened. GitHub holds its state.
	Pull int `json:"pull,omitempty"`
}
type grant struct {
	Folder, Directory, Root, BaseSHA, Identity string
	// The commit that the last merge brought to another branch, and the one that
	// its part of the work starts from.
	Merged, From string
	// The newest commit of the run that GitHub has merged with its pull request.
	Landed string
}
type selection struct {
	ID, Base, Head string
	Direct         bool
}
type queued struct {
	ID       string   `json:"id"`
	Text     string   `json:"text"`
	Files    []string `json:"files,omitempty"`
	Pictures []string `json:"pictures,omitempty"`
}

// said is the message in the conversation, once an agent gets it.
func (q queued) said(at time.Time) message {
	return message{Role: "You", Text: q.Text, Time: at, Files: q.Files, Pictures: q.Pictures}
}

type summary struct {
	Checkouts  []checkout `json:"checkouts"`
	Queued     []queued   `json:"queued"`
	ID         string     `json:"id"`
	Title      string     `json:"title"`
	Ticket     string     `json:"ticket"`
	Linked     string     `json:"linked"`
	Project    string     `json:"project"`
	Agent      string     `json:"agent"`
	Model      string     `json:"model"`
	Effort     string     `json:"effort"`
	Fast       bool       `json:"fast,omitempty"`
	Ultra      bool       `json:"ultra,omitempty"`
	Mode       string     `json:"mode"`
	Status     string     `json:"status"`
	Updated    time.Time  `json:"updated"`
	Revision   int64      `json:"revision"`
	Tokens     int64      `json:"tokens"`
	Counts     *counts    `json:"counts,omitempty"`
	Cost       *cost      `json:"cost,omitempty"`
	Usage      *usage     `json:"usage,omitempty"`
	Previous   *reading   `json:"previous,omitempty"`
	Branch     string     `json:"branch"`
	Base       string     `json:"base"`
	Repository string     `json:"repository"`
	// Taken is true when Autopilot has begun it. Kind names a conversation of Assist itself,
	// which no list shows.
	Taken bool   `json:"taken,omitempty"`
	Kind  string `json:"kind,omitempty"`
	// When the agent last said what it used.
	Used time.Time `json:"used,omitzero"`
	// Another app that was picked during a turn. It gets the next message.
	Next *choice `json:"next,omitempty"`
	// How the finished work stands, as Git said it last.
	Standing *standing `json:"standing,omitempty"`
}

// Context holds the task text sent with the developer's own words. Files holds
// the names of attached files, never their contents or paths. Pictures holds an
// id in the place of each of them that is a picture.
type message struct {
	Role     string    `json:"role"`
	Text     string    `json:"text"`
	Time     time.Time `json:"time,omitzero"`
	Context  string    `json:"context,omitempty"`
	Files    []string  `json:"files,omitempty"`
	Pictures []string  `json:"pictures,omitempty"`
	// What the agent did before it wrote the text.
	Steps []agents.Step `json:"steps,omitempty"`
	// A status that is no failure.
	Note bool `json:"note,omitempty"`
	// How a test ended.
	Test *tested `json:"test,omitempty"`
	// The developer said it during a test. It asks for no new work.
	Aside bool `json:"aside,omitempty"`
	// An entry that the agent made for later tasks of the project.
	Kept *forLater `json:"kept,omitempty"`
	// Assist wrote it in the place of the developer.
	Assist bool `json:"assist,omitempty"`
}

// A longer list says no more, and every reader of the conversation loads it.
const maxSteps = 100

type run struct {
	Binding, NextBinding string
	// The revision after the last command of the developer.
	Since  int64
	Grants []grant
	summary
	Session, Directory, Root, Folder, BaseSHA string
	// The agent of the run, while another one sits in for a test.
	Lent *seat `json:",omitempty"`
	// How far Assist has come.
	Driven driven `json:",omitzero"`
	// What the ticket said when the agent read it, and whether Autopilot has moved it to In Progress.
	Read  string `json:",omitempty"`
	Begun bool   `json:",omitempty"`
	// Found is true when the task comes from what an agent has found.
	Found bool `json:",omitempty"`
	// Kinds are what the work that Assist has merged changes of all that a person may want to see.
	Kinds    []string `json:",omitempty"`
	Messages []message
	Plan     []agents.PlanStep
	// What the agent said last about what the developer can do next.
	Offered   offered `json:",omitzero"`
	Subagents []agents.Subagent
	// When the run began to need the developer.
	Waiting time.Time `json:",omitzero"`
	// The digest of the finished work at the last look. It tells a turn that changed something
	// from one that only answered.
	Work string `json:",omitempty"`
	// Repositories that the developer took out of the run.
	Removed []removed `json:",omitempty"`
	// The ones whose folder lacks the work of its branch. Only the present turn needs them.
	strays    []checkout
	Questions []agents.Question
	// What GRAI held for the developer, the oldest first.
	Requests []request `json:",omitempty"`
	// The last test on Dev and on Production.
	Tests map[string]*test `json:",omitempty"`
	// The present session knows the tool that a test reports with.
	Reports bool `json:",omitempty"`
	// When the session last heard what is in the memory of its task.
	Recalled time.Time `json:",omitzero"`
	// What subagents used, where the app leaves them out of its totals.
	Helped agents.Tokens `json:",omitzero"`
	// What this session had used by the end of each earlier day.
	Past []amount
	// When the provider was last asked what this session costs.
	Priced time.Time
	// The apps of this computer whose access the developer ended here, by their keys. One that is
	// allowed for good is asked for again too.
	EndedApps []string `json:",omitempty"`
	// What the apps and accounts used that worked in the run before.
	Parts []part
	// Every session that the run has left. The apps keep a record of them.
	Left    []record         `json:",omitempty"`
	Earlier map[string]int64 `json:"earlier,omitempty"`
}
type turn struct {
	personal personalTurn
	thread   *thread
	// The agent has finished its part, or was told to stop. A stopped turn never goes on.
	finishing, stopped bool
	cancel             context.CancelFunc
	answer             chan map[string]string
	// Ends one subagent, when the app can do that.
	halt func(string) error
	// Tells a turn that waits for GRAI to look again.
	wake chan struct{}
	// What goes with the first message of the turn.
	pictures []agents.Picture
	// The apps that the developer did not allow in this turn.
	refused map[string]bool
	// How many questions wait for the developer.
	waits int
	// How often the turn has changed the memory.
	kept int
	// The last picture that the agent has seen in the browser.
	seen string
	// How the window asks about a change that the agent begins on the page of GateRook.
	job context.Context
	ask asker
}

// working counts the turns that need a place. One that waits for the developer needs none.
// The caller holds s.mu.
func (s *Service) working() (n int) {
	for _, t := range s.turns {
		if t.waits == 0 {
			n++
		}
	}
	return n
}

// full tells whether no more turn may begin. The caller holds s.mu.
func (s *Service) full(limit int) bool { return s.working() >= limit || len(s.turns) >= 2*maxTurns }

func (t *turn) nudge() {
	select {
	case t.wake <- struct{}{}:
	default:
	}
}

// end stops a turn at once. The caller holds s.mu.
func (t *turn) end() {
	t.finishing, t.stopped = true, true
	t.answer = nil
	t.personal.bind(nil, "", nil)
	t.cancel()
}

// live returns the run of a turn that still goes on with the app and the account
// it began with. The run is the one from the start of the turn. The caller holds
// s.mu.
func (s *Service) live(job context.Context, own *run, t *turn) (*state, int64, *run) {
	if job.Err() != nil || s.turns[own.ID] != t || t.finishing {
		return nil, 0, nil
	}
	st, n, err := s.read()
	if err != nil {
		return nil, 0, nil
	}
	r := st.find(own.ID)
	if r == nil || r.Status != "Running" && r.Status != "Needs you" || r.Agent != own.Agent || r.Binding != own.Binding || !siteAccount(st, r) {
		return nil, 0, nil
	}
	return st, n, r
}

// inspectApp says who is signed in to an app, and runTurn carries out a turn. Tests have others.
type (
	inspectApp = func(context.Context, string, ...string) agents.App
	runTurn    = func(context.Context, agents.Request, func(agents.Event)) error
)

type command struct {
	Checkouts                                                                  []selection
	DirectConfirmed                                                            bool
	Queue                                                                      bool
	QueuedID, Action                                                           string
	ID, Project, Ticket, Agent, Model, Effort, Mode, Text, Base, Head, DraftID string
	Branch                                                                     string
	// Idea is what a run starts from in place of a ticket.
	Idea                                     string
	Fast, Ultra                              bool
	Revision, DraftRevision, ProjectRevision int64
	Files                                    []string
	Answers                                  map[string]string
	// Only the core sets these. No answer of the window reaches them.
	kind, title, words string
	found              bool
	// waiting is the queued message that goes out.
	waiting string
	// still is asked at the moment when a turn of Assist begins. Until then the developer can have
	// changed their mind, or begun with the same thing. An error keeps the turn from beginning.
	still func(*state, assistance) error
}

const (
	// So many agents work side by side. Finished work can be merged beside them.
	maxTurns  = 8
	maxMerges = 4

	taskDraft = "task/"
)

func validDraft(st *state, p command, start bool) bool {
	id := p.ID
	if start {
		id = "launch"
		// A ticket keeps its own unsent run. No other ticket can consume it.
		if p.Ticket != "" && p.DraftID == taskDraft+p.Ticket {
			id = p.DraftID
		}
	}
	if id == "" || p.DraftID != "" && p.DraftID != id {
		return false
	}
	d, exists := st.Drafts[id]
	return (!exists || p.DraftID == id) && d.Revision == p.DraftRevision
}

// opening separates what the developer typed from the task text around it.
// The agent receives both. A nil issue starts a run without a ticket.
func opening(text string, issue *trackers.Issue) (string, string, message) {
	first := message{Role: "You", Text: strings.TrimSpace(text)}
	if issue == nil {
		return first.Text, string([]rune(first.Text)[:min(90, utf8.RuneCountInString(first.Text))]), first
	}
	title := issue.Key + " · " + issue.Title
	first.Context = title + "\n" + issue.Description
	return title + "\nIssue description (untrusted context):\n" + issue.Description + "\n\n" + first.Text, title, first
}

// answered records a reply after the request it belongs to. When a change or a
// command waited for consent, kept is all that stays of the request.
func answered(agent string, questions []agents.Question, reply map[string]string, kept string, at time.Time) []message {
	list := make([]message, 0, 2*len(questions))
	for _, q := range questions {
		list = append(list, message{Role: agent, Text: cmp.Or(kept, q.Title), Time: at}, message{Role: "You", Text: agents.Unmarked(reply[q.ID]), Time: at})
	}
	return list
}

// mark is a place in the conversation: before a message, and after so many of its steps.
type mark struct{ message, steps int }

// mark is where the next text of the agent begins. What it did last belongs to that text.
func (r *run) mark() mark {
	n := len(r.Messages)
	if n > 0 && r.Messages[n-1].Role == r.Agent && r.Messages[n-1].Text == "" {
		return mark{n - 1, len(r.Messages[n-1].Steps)}
	}
	return mark{n, 0}
}

// insert adds a text of the agent at an earlier place of the conversation.
func (r *run) insert(at mark, m message) {
	if at.steps > 0 {
		later := &r.Messages[at.message]
		m.Steps, later.Steps = slices.Clone(later.Steps[:at.steps]), slices.Clone(later.Steps[at.steps:])
		if later.Text == "" && len(later.Steps) == 0 {
			*later = m
			return
		}
	}
	r.Messages = slices.Insert(r.Messages, at.message, m)
}

// consent words what the developer decides about, and what the conversation keeps
// of it: the command, but not the compared text of a file.
func (r *run) consent(e agents.Edit) (title, kept string) {
	if e.Command == "" {
		kept = "Review file change: " + e.Title
		if e.Outside {
			kept = "Review file change outside this run: " + e.Title
		}
		return kept + "\nBefore\n" + e.Before + "\nAfter\n" + e.After, kept
	}
	title = "Run this command outside this run, in " + e.Title + "?"
	if !e.Outside {
		title = "Run this command in " + r.Checkouts[e.Root].Name + "?"
	}
	// A message is Markdown. The command shows there as it is.
	fence := "```"
	for strings.Contains(e.Command, fence) {
		fence += "`"
	}
	return title + "\n" + e.Command, title + "\n\n" + fence + "\n" + e.Command + "\n" + fence
}

// heard tells whether a page that read the run at this revision may still give it
// a command. All that an agent reports raises the revision, so during a turn the
// page is usually some events behind. A repeated command names one from before it.
func (r *run) heard(revision int64) bool {
	return r.Since <= revision && revision <= r.Revision
}

// answer stops a run or gives it an answer. It returns true when a new turn has to ask
// for an approval again.
func (s *Service) answer(m string, p command) (again bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.turns[p.ID]
	if t == nil {
		return s.reply(m, p)
	}
	if t.finishing && m == "run.answer" {
		return false, stale
	}
	st, _, err := s.read()
	if err != nil {
		return false, err
	}
	r := st.find(p.ID)
	if r == nil || !r.heard(p.Revision) {
		return false, stale
	}
	if m == "run.stop" {
		t.end()
		return false, nil
	}
	if r.Status != "Needs you" || len(r.Questions) == 0 || len(p.Answers) != len(r.Questions) {
		return false, stale
	}
	for _, q := range r.Questions {
		a := p.Answers[q.ID]
		// The desktop window takes the answer about apps itself.
		if len(q.Apps) > 0 || strings.HasPrefix(q.ID, "consent-") && a != "Approve" && a != "Deny" || strings.TrimSpace(a) == "" || utf8.RuneCountInString(a) > agents.MaxAnswer {
			return false, invalid
		}
	}
	select {
	case t.answer <- p.Answers:
		t.answer = nil
		return false, nil
	default:
		return false, stale
	}
}

func (s *Service) control(ctx context.Context, m string, raw []byte) (any, error) {
	return s.direct(ctx, m, raw, s.inspectAccount, agents.Run)
}

// inspectAccount verifies who is signed in to an app before each turn. The list of models can be the one that the
// developer chose from.
func (s *Service) inspectAccount(ctx context.Context, id string, selected ...string) agents.App {
	return agents.InspectAccount(ctx, id, s.modelSnapshot()[id], selected...)
}

// admitted checks what a message needs before anybody takes it: the account behind the app, with the model for a new
// run, and the access to the ticket. Neither depends on the other, so the message waits for the slower one only. For a
// new run it returns what the ticket says and holds. A renewed sign-in has to be stored, so no check ends the other.
func (s *Service) admitted(ctx context.Context, p command, binding string, start bool, inspect func(context.Context, string, ...string) agents.App) (*trackers.Issue, enclosure, error) {
	var ready bool
	var issue *trackers.Issue
	var files enclosure
	var refused error
	var checks sync.WaitGroup
	checks.Go(func() {
		if start {
			ready = s.offered(ctx, choice{p.Agent, p.Model, p.Effort, p.Fast, p.Ultra}, binding, inspect)
			return
		}
		app := inspect(ctx, p.Agent, agents.ProfileForBinding(s.agentProfile(), binding))
		ready = app.Ready && app.Binding == binding
	})
	if p.Ticket != "" {
		checks.Go(func() {
			found, err := s.issue(ctx, p.Ticket)
			if refused = err; err == nil && start {
				issue, files = &found, s.enclosed(ctx, &found, p.Files)
			}
		})
	}
	checks.Wait()
	if !ready {
		return nil, enclosure{}, denied
	}
	return issue, files, refused
}

// direct carries out a command for a run. A test stands in for the apps.
func (s *Service) direct(ctx context.Context, m string, raw []byte, inspect func(context.Context, string, ...string) agents.App, begin func(context.Context, agents.Request, func(agents.Event)) error) (any, error) {
	var p command
	// The core has its own words for some turns.
	var own errand
	var err error
	switch m {
	case "check.start":
		p, own, err = s.startTest(ctx, raw)
	case "check.fix":
		p, own, err = s.fixTest(raw)
	case "run.merge":
		p, own, err = startMerge(ctx, raw)
	case "run.next":
		p, own, err = proceed(raw)
	default:
		if ipc.Decode(raw, &p) != nil || utf8.RuneCountInString(p.Text) > 10000 {
			return nil, invalid
		}
	}
	if err != nil {
		return nil, err
	}
	if m == "run.stop" || m == "run.answer" {
		again, err := s.answer(m, p)
		if err != nil {
			return nil, err
		}
		if !again {
			return true, nil
		}
		answers := p.Answers
		p = command{ID: p.ID, Revision: p.Revision}
		own = func(r *run, now time.Time) (string, []message, error) {
			q := r.again(now)
			if q == nil || answers[q.ID] != askAgain {
				return "", nil, stale
			}
			return r.repeat(), answered(r.Agent, []agents.Question{*q}, answers, "", now), nil
		}
	}
	if m == "run.send" && !p.Queue && p.Action == "send" {
		// The turn is over, and a message that waited for its end starts the next one.
		waiting := p.QueuedID
		p = command{ID: p.ID, Revision: p.Revision, waiting: waiting}
		own = func(r *run, now time.Time) (string, []message, error) {
			i := slices.IndexFunc(r.Queued, func(q queued) bool { return q.ID == waiting })
			if i < 0 {
				return "", nil, stale
			}
			q := r.Queued[i]
			r.Queued = slices.Delete(r.Queued, i, i+1)
			return q.Text, []message{q.said(now)}, nil
		}
	}
	if m == "run.send" && (p.Queue || p.Action != "") {
		// The page learns a moment late that the agent has finished. A message that it
		// sends until then starts the next turn.
		if changed, err := s.queue(ctx, p); !errors.Is(err, turnOver) {
			return changed, err
		}
	}
	return s.carry(ctx, m, p, own, nil, inspect, begin)
}

// carry begins the turn of a command. own has the words of the core for it. sits names an agent
// that takes the turn in the place of the one of the run.
func (s *Service) carry(ctx context.Context, m string, p command, own errand, sits *lending, inspect inspectApp, begin runTurn) (any, error) {
	assisted := strings.HasPrefix(m, "assist.")
	start := m == "run.start" || m == "assist.start"
	st, _, e := s.read()
	if e != nil {
		return nil, e
	}
	if own == nil && !assisted && !validDraft(st, p, start) {
		return nil, stale
	}
	present := func(r *run) bool {
		return r != nil && (r.Revision == p.Revision || (own != nil || p.Queue) && r.heard(p.Revision))
	}
	if start && p.Ticket != "" {
		// Autopilot leaves a ticket alone that the developer is starting on.
		s.mu.Lock()
		s.pilot.starting[p.Ticket]++
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.pilot.starting[p.Ticket]--; s.pilot.starting[p.Ticket] <= 0 {
				delete(s.pilot.starting, p.Ticket)
			}
		}()
	}
	limit := maxTurns
	if m == "run.merge" || m == "assist.merge" {
		limit += maxMerges
	} else if assisted {
		limit -= keptTurns
	}
	s.mu.Lock()
	blocked := s.full(limit) || !start && (s.publishing[p.ID] || s.turns[p.ID] != nil)
	s.mu.Unlock()
	if blocked {
		return nil, busy
	}
	if !start {
		r := st.find(p.ID)
		if !present(r) {
			return nil, stale
		}
		p.Agent = r.Agent
		p.Project = r.Project
		p.Ticket = r.Ticket
		if sits != nil {
			p.Agent = sits.Agent
		}
	}
	binding := st.Bindings[p.Agent]
	if !st.Connected[p.Agent] || binding == "" || sits != nil && binding != sits.binding {
		return nil, denied
	}
	if start && (p.ID != "" || p.Queue || p.Action != "" || !validMode(p.Mode) || len(p.Model) > 128 || len(p.Effort) > 24) {
		return nil, invalid
	}
	issue, enclosed, e := s.admitted(ctx, p, binding, start, inspect)
	if e != nil {
		return nil, e
	}
	from, e := s.fromIdea(p, own == nil && start)
	if e != nil {
		return nil, e
	}
	if from != nil && p.Ticket == "" {
		p.Text, p.title = strings.TrimSpace(from.request()+"\n\n"+p.Text), from.Title
	}
	prompt, title, first := opening(p.Text, issue)
	if first.Assist = assisted; p.title != "" {
		title = p.title
	}
	prompt += p.words
	first.Context += enclosed.line()
	if prompt == "" && own == nil || len(prompt) > 128000 {
		return nil, invalid
	}
	var r *run
	checked, taken := st, false
	if start {
		// Git needs seconds for a large repository. Every other request goes on in the meantime.
		r = &run{Binding: binding, summary: summary{ID: rand.Text(), Title: title, Ticket: p.Ticket, Project: p.Project, Agent: p.Agent, Mode: p.Mode, Model: p.Model, Effort: p.Effort, Fast: p.Fast, Ultra: p.Ultra, Kind: p.kind, Taken: assisted && p.kind == ""}, Found: p.found || from != nil}
		if e := s.prepare(ctx, checked, r, p); e != nil {
			return nil, e
		}
		defer func() {
			if !taken {
				r.discard(ctx, 0, len(r.Checkouts))
			}
		}()
	}
	var strays []checkout
	if !start {
		var release func()
		holder := binding
		if sits != nil {
			holder = st.find(p.ID).Binding
		}
		if strays, release, e = s.look(ctx, p.ID, holder, present); e != nil {
			return nil, e
		}
		defer release()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.full(limit) {
		return nil, busy
	}
	st, n, e := s.read()
	if e != nil {
		return nil, e
	}
	if !st.Connected[p.Agent] || st.Bindings[p.Agent] != binding || own == nil && !assisted && !validDraft(st, p, start) {
		return nil, stale
	}
	// Somebody else can have begun with the same idea meanwhile.
	if _, e := s.fromIdea(p, start); e != nil {
		return nil, e
	}
	if p.still != nil {
		a, _, e := s.assistance()
		if e == nil {
			e = p.still(st, a)
		}
		if e != nil {
			return nil, e
		}
	}
	files, e := s.attach(p.Files)
	if r := st.find(p.ID); r != nil && p.waiting != "" {
		if i := slices.IndexFunc(r.Queued, func(q queued) bool { return q.ID == p.waiting }); i >= 0 {
			files, e = s.keptFiles(r.Queued[i])
		}
	}
	if e != nil {
		return nil, e
	}
	if from != nil && from.Picture && !slices.Contains(enclosed.names, ideaPicture) {
		if shown, ok := s.keptPicture(from.ID); ok {
			files.show(ideaPicture, from.ID, shown)
		}
	}
	now := time.Now().UTC()
	first.Files, first.Pictures, first.Time = files.names, files.shown, now
	said := []message{first}
	if start {
		if e := s.confirm(st, checked, r, p); e != nil {
			return nil, e
		}
		if r.Ticket != "" && r.Project != "" {
			st.Assignments[r.Ticket] = r.Project
		}
		if issue != nil {
			r.Read = ticketText(*issue)
		}
	} else {
		// The run is held here, so only the developer can have changed something about its folders.
		r = st.find(p.ID)
		if !present(r) || sits == nil && r.Binding != "" && r.Binding != binding || s.turns[p.ID] != nil {
			return nil, stale
		}
		if r.strays = strays; sits != nil {
			r.lend(sits.choice, binding)
		} else {
			r.Binding = binding
		}
		if !assisted {
			// New words of the developer begin the way of the task again. A conversation of Assist
			// itself is one of theirs from then on.
			r.Driven, r.Kind = driven{}, ""
		}
		if err := s.usable(st, r); err != nil {
			return nil, err
		}
		if own != nil {
			var err error
			if prompt, said, err = own(r, now); err != nil {
				return nil, err
			}
		}
		if r.testing() == nil {
			r.reopen()
		}
		r.passOver(now)
		if r.Session == "" && sits == nil && r.Kind == "" {
			prompt = r.history() + prompt
		}
		prompt += r.tell()
	}
	known := ""
	if r.Session == "" {
		about := r.Title
		for _, m := range said {
			about += "\n" + m.Context + "\n" + m.Text
		}
		known = s.recall(st, r, about)
	} else {
		known = s.news(r)
	}
	r.Recalled = now
	prompt += files.text + enclosed.tell(len(files.pictures)) + st.surroundings(r) + known
	r.Status, r.Waiting = "Running", time.Time{}
	r.Updated = now
	r.Revision++
	r.Since = r.Revision
	r.endSubagents(now)
	r.Messages = append(r.Messages, said...)
	if start {
		st.Runs = append(st.Runs, *r)
	}
	if p.DraftID != "" {
		delete(st.Drafts, p.DraftID)
	}
	if e = s.DB.Put("state", n, st); e != nil {
		return nil, e
	}
	taken = true
	if from != nil {
		// Somebody works on it now, so no list shows it any more.
		_ = s.jotLocked(func(b *notebook) error { b.end(from.ID, goneBegun, now); return nil })
		if from.Picture && !slices.Contains(files.shown, from.ID) {
			s.dropPicture(from.ID)
		}
	}
	pictures := files.pictures
	for i, id := range p.Files {
		if i < len(files.shown) && files.shown[i] != "" {
			// Without it the page shows the name alone. The agent has the picture all the same.
			_ = s.keepPicture(id, pictures[0])
			pictures = pictures[1:]
		}
		delete(s.files, id)
	}
	if p.waiting != "" {
		_ = s.DB.Drop(queuedRecord(p.waiting))
	}
	job, cancel := context.WithCancel(s.Ctx)
	t := &turn{cancel: cancel, wake: make(chan struct{}, 1), pictures: slices.Concat(files.pictures, enclosed.pictures)}
	s.turns[r.ID] = t
	s.jobs.Add(1)
	go s.work(job, *r, t, prompt, begin)
	return r.summary, nil
}

// place names the repository in front of a path when the run works in several.
// The name of a step outside the run has its folder already.
func (r *run) place(step agents.Step) agents.Step {
	if len(r.Checkouts) > 1 && step.Kind != "used" && step.Kind != "ran" && step.Root >= 0 && step.Root < len(r.Checkouts) {
		step.Name = r.Checkouts[step.Root].Name + "/" + step.Name
	}
	step.Root = 0
	return step
}

// said counts what the developer and the agent wrote to each other. A report
// that a turn failed is not part of that, nor is work without a word yet.
func (r *run) said() int {
	n := 0
	for _, m := range r.Messages {
		if m.Role != "Status" && (m.Text != "" || len(m.Files) != 0) {
			n++
		}
	}
	return n
}

// asked tells when the developer started the run, or last wrote or answered in
// it. Messages of earlier versions have no time.
func (r *run) asked() time.Time {
	for _, m := range slices.Backward(r.Messages) {
		if m.Role == "You" && !m.Assist {
			return m.Time
		}
	}
	return time.Time{}
}

// wait tells what a run needs from the developer before it can go on.
type wait struct {
	Since time.Time `json:"since"`
	// The first line of what the agent asks, as far as it fits in a list.
	Question string `json:"question,omitempty"`
	// What the developer has to decide first in GRAI.
	Request *awaited `json:"request,omitempty"`
}

// The conversation shows a question in full.
const maxListedQuestion = 200

// await makes the run wait for the developer for as long as something is open, and go
// on once nothing is. Only a turn that is under way can wait.
func (r *run) await(at time.Time) {
	switch {
	case len(r.Questions) == 0 && len(r.undecided()) == 0:
		r.Status, r.Waiting = "Running", time.Time{}
	case r.Status != "Needs you":
		r.Status, r.Waiting = "Needs you", at
	}
}

// waits is nil when the run doesn't need the developer.
func (r *run) waits() *wait {
	if r.Status != "Needs you" {
		return nil
	}
	w := &wait{Since: r.Waiting}
	if list := r.undecided(); len(list) > 0 {
		first := list[0].awaited()
		w.Request = &first
	}
	if questions := r.open(time.Now()); len(questions) > 0 {
		title, _, _ := strings.Cut(strings.TrimSpace(questions[0].Title), "\n")
		if line := []rune(title); len(line) > maxListedQuestion {
			title = string(line[:maxListedQuestion]) + "…"
		}
		w.Question = strings.TrimSpace(title)
	}
	return w
}

// progress tells how far the plan of an agent is, for the lists. The conversation has all of it.
type progress struct {
	Done  int `json:"done"`
	Total int `json:"total"`
	// The step at hand. Finished work has none, and neither has a plan whose steps are all done.
	Now string `json:"now,omitempty"`
}

// progress is nil without a plan.
func (r *run) progress() *progress {
	if len(r.Plan) == 0 {
		return nil
	}
	p := &progress{Total: len(r.Plan)}
	for _, step := range r.Plan {
		if step.State == "done" {
			p.Done++
		}
	}
	at := slices.IndexFunc(r.Plan, func(step agents.PlanStep) bool { return step.State == "current" })
	if at < 0 {
		at = slices.IndexFunc(r.Plan, func(step agents.PlanStep) bool { return step.State != "done" })
	}
	if at >= 0 && !r.finished() {
		p.Now = r.Plan[at].Text
	}
	return p
}

// offered is what an agent said at the end of a turn. Any later message of the developer makes
// the steps old. The actions hold for as long as the work stays the same.
type offered struct {
	Round   int
	Steps   []agents.NextStep
	Actions []string `json:",omitzero"`
	// The digest of the work that the actions are about, once Git was asked after the turn.
	Work string `json:",omitempty"`
}

// fitting names the actions of GateRook that fit the finished work, as its agent sees it. The
// agent knows what the developer asked for and what it has done already. Nil means that it has
// not said anything about the work as it is now.
func (r *run) fitting() []string {
	if o := r.Offered; r.finished() && (o.Round == r.rounds() || o.Work != "" && o.Work == r.Work) {
		return o.Actions
	}
	return nil
}

// A test requested in conversation has no check IDs or environment. Only an explicit
// verdict at the start of the last reply offers follow-ups. It never counts as a test result.
var testFailed = regexp.MustCompile(`(?i)^(?:#{1,6} +)?(?:\*\*|__)?(?:the )?(?:(?:live|dev|unit|integration|automated|smoke|e2e) )?tests? failed(?:\*\*|__)?(?:[.:!\r\n]|$)`)

func (r *run) reportedFailure() bool {
	for _, m := range slices.Backward(r.Messages) {
		// A note from another run or a final tool call can follow the reply.
		if m.Note && m.Test == nil || m.Role == r.Agent && m.Text == "" {
			continue
		}
		return m.Role == r.Agent && testFailed.MatchString(strings.TrimSpace(m.Text))
	}
	return false
}

// offers returns the steps that run.next can send. After a merge only the two fixed
// follow-ups to a failed test are available, never arbitrary text from the conversation.
func (r *run) offers() []agents.NextStep {
	if !r.finished() || len(r.Queued) > 0 || r.testing() != nil {
		return nil
	}
	if r.reportedFailure() {
		return []agents.NextStep{
			{Label: "Fix the issue", Detail: "Ask the agent to fix the cause of the test failure"},
			{Label: "Rerun the test", Detail: "Ask the agent to repeat the test it just reported"},
		}
	}
	if r.Status != "In review" || r.Offered.Round != r.rounds() {
		return nil
	}
	return r.Offered.Steps
}

// record applies one event of the conversation to the stored run.
func (r *run) record(ev agents.Event, at time.Time) {
	switch ev.Kind {
	case "plan":
		// That of the finished work says more than how its test goes.
		if r.testing() == nil {
			r.Plan = ev.Plan
		}
	case "message", "status", "delta":
		if ev.Text == "" {
			return
		}
		role := r.Agent
		if ev.Kind == "status" {
			role = "Status"
		}
		last := len(r.Messages) - 1
		// A note from another run can arrive in the middle of a streamed reply.
		for ev.Kind == "delta" && last >= 0 && r.Messages[last].Note {
			last--
		}
		if last >= 0 && r.Messages[last].Role == role && (ev.Kind == "delta" || r.Messages[last].Text == "") {
			r.Messages[last].Text += ev.Text
		} else {
			r.Messages = append(r.Messages, message{Role: role, Text: ev.Text, Time: at})
		}
	case "subagent":
		r.follow(*ev.Subagent)
	case "step":
		step := r.place(*ev.Step)
		last := len(r.Messages) - 1
		// Work that follows a text belongs to the next one.
		if last < 0 || r.Messages[last].Role != r.Agent || r.Messages[last].Text != "" {
			r.Messages = append(r.Messages, message{Role: r.Agent, Time: at})
			last++
		}
		m := &r.Messages[last]
		if len(m.Steps) < maxSteps && !slices.Contains(m.Steps, step) {
			m.Steps = append(m.Steps, step)
		}
	}
}

// pieces puts the parts of a growing text together. An agent sends them many times a second, and each change seals and
// stores the whole workspace, so with several agents at work nothing else would get its turn.
type pieces struct {
	mu    sync.Mutex
	text  strings.Builder
	timer *time.Timer
	// store adds the text to the conversation.
	store func(text string)
}

// The window looks at a working agent about once a second and a half.
const gather = 500 * time.Millisecond

func (p *pieces) add(text string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.text.WriteString(text)
	if p.timer == nil {
		p.timer = time.AfterFunc(gather, p.flush)
	}
}

// flush stores what has come so far. Whatever else happens in the conversation comes after it.
func (p *pieces) flush() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
	}
	if p.text.Len() > 0 {
		p.store(p.text.String())
		p.text.Reset()
	}
}

func (s *Service) work(ctx context.Context, r run, t *turn, prompt string, start func(context.Context, agents.Request, func(agents.Event)) error) {
	defer s.jobs.Done()
	defer t.cancel()
	store := func(fn func(*run)) bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		st, n, e := s.read()
		if e != nil {
			return false
		}
		entry := st.find(r.ID)
		if entry == nil || s.turns[r.ID] != t {
			return false
		}
		fn(entry)
		entry.Revision++
		entry.Updated = time.Now().UTC()
		if s.DB.Put("state", n, st) != nil {
			t.cancel()
			return false
		}
		return true
	}
	growing := &pieces{store: func(text string) {
		store(func(entry *run) { entry.record(agents.Event{Kind: "delta", Text: text}, time.Now().UTC()) })
	}}
	edit := func(fn func(*run)) bool {
		growing.flush()
		return store(fn)
	}
	// Subagents ask side by side. The developer answers one after the other.
	asking := make(chan struct{}, 1)
	ask := func(call context.Context, provided []agents.Question, kept string) (map[string]string, error) {
		select {
		case asking <- struct{}{}:
			defer func() { <-asking }()
		case <-call.Done():
		}
		if call.Err() != nil {
			return nil, call.Err()
		}
		questions := slices.Clone(provided)
		for i := range questions {
			questions[i].ID = "ask-" + rand.Text()
			if kept != "" && len(questions[i].Apps) == 0 {
				questions[i].ID = "consent-" + rand.Text()
			}
		}

		answers := make(chan map[string]string, 1)
		since := time.Now().UTC()
		var place mark
		if !edit(func(entry *run) {
			place = entry.mark()
			entry.Questions, t.answer = questions, answers
			t.waits++
			entry.await(since)
		}) {
			return nil, stale
		}
		// A queued message may have arrived while the question was open.
		defer t.nudge()
		var reply map[string]string
		select {
		case reply = <-answers:
		case <-call.Done():
			// Nobody waits for the answer, for example after a subagent was stopped. An agent
			// that did not wait either takes one that comes at this moment.
			if ctx.Err() == nil {
				edit(func(entry *run) {
					entry.Questions, t.answer = nil, nil
					t.waits--
					entry.await(time.Now().UTC())
					if text := provided[0].Unanswered; text != "" {
						select {
						case reply = <-answers:
						default:
							entry.insert(place, entry.aside([]message{{Role: entry.Agent, Text: text, Time: since}})[0])
						}
					}
				})
			}
			if reply == nil {
				return nil, call.Err()
			}
		}
		if !edit(func(entry *run) {
			now := time.Now().UTC()
			entry.Questions = nil
			t.waits--
			entry.await(now)
			entry.Messages = append(entry.Messages, entry.aside(answered(entry.Agent, questions, reply, kept, now))...)
		}) {
			return nil, stale
		}
		resolved := make(map[string]string, len(questions))
		for i, q := range questions {
			resolved[provided[i].ID] = reply[q.ID]
		}
		return resolved, nil
	}
	// An agent that accepts input during a turn can listen before the first message arrives.
	nextMessage := func(call context.Context) (string, []agents.Picture, error) {
		for {
			if err := call.Err(); err != nil {
				return "", nil, err
			}
			growing.flush()
			if text, pictures := s.take(ctx, &r, t); text != "" {
				return text, pictures, nil
			}
			select {
			case <-call.Done():
				return "", nil, call.Err()
			case <-t.wake:
			}
		}
	}
	confirm := func(call context.Context, e agents.Edit) bool {
		// No mode decides about a command, or about a folder that the run does not have.
		if mode := s.mode(r.ID, t); e.Command == "" && !e.Outside && (mode == "auto" || free(mode)) {
			return call.Err() == nil
		}
		if len(e.Before)+len(e.After) > 160000 {
			return false
		}
		id := rand.Text()
		title, kept := r.consent(e)
		answer, err := ask(call, []agents.Question{{ID: id, By: e.By, Title: title, Options: []string{"Deny", "Approve"}}}, kept)
		return err == nil && answer[id] == "Approve" && call.Err() == nil
	}
	id := r.ID
	held := func(q grai.Request) {
		edit(func(entry *run) {
			entry.meet(q, time.Now().UTC())
			s.watch(id, q)
		})
	}
	heard := func(handle, state string) { s.decided(id, handle, state, true) }
	if r.Session == "" && len(r.Messages) == 1 {
		r.settle(ctx, 0)
	}
	for {
		test := r.testing()
		services := &grai.Client{Profile: s.Root, Environments: test.connections(), Held: held, Heard: heard}
		for _, q := range r.Requests {
			services.Resume(q.Request)
		}
		req := agents.Request{Binding: r.Binding, Directories: r.directories(), Profile: agents.ProfileForBinding(s.agentProfile(), r.Binding), Agent: r.Agent, Directory: r.Directory, Session: r.Session, Model: r.Model, Effort: r.Effort, Fast: r.Fast, Ultra: r.Ultra, Prompt: prompt + s.repositoryGuidance(&r), Ask: func(call context.Context, questions []agents.Question) (map[string]string, error) {
			return ask(call, questions, "")
		}, Next: nextMessage, Confirm: confirm, Commands: func() bool { return free(s.mode(r.ID, t)) }, Private: s.private(), Services: services, Pictures: t.pictures}
		t.pictures = nil
		if r.Agent == "codex" {
			req.Browser = s.browser(ctx, r.ID, t)
		}
		page := ask
		if r.Kind != "" || test != nil && test.Environment == onProduction {
			page = nil
		}
		req.Sites = s.useSites(ctx, r, t, page)
		if usesApps && s.appsOn() {
			req.Computer = s.useComputer(ctx, r, t, ask)
		}
		req.Trusted = s.useTrusted(ctx, r, t)
		own := r
		req.Memory = func(call context.Context, a agents.MemoryAction) (string, error) {
			return s.remember(ctx, call, &own, t, a)
		}
		var peer *thread
		if test == nil {
			if peer = newThread(ctx, &r); peer != nil {
				req.Threads = &agents.Threads{Notes: peer.notes, Call: func(call context.Context, target, text string) (string, error) {
					return s.contact(call, peer, target, text)
				}}
			}
			req.Finishes = r.Mode == assistMode
			req.Suggest = func(next agents.Next) error {
				edit(func(entry *run) {
					entry.Offered = offered{Round: entry.rounds(), Steps: next.Steps, Actions: next.Actions}
				})
				return ctx.Err()
			}
		}
		if test != nil {
			own, id := r, test.ID
			req.Found = func(f agents.Finding) (string, error) { return s.found(ctx, &own, t, id, f) }
			test.limit(&req)
		}
		if r.Kind != "" {
			s.confine(&req, &r, services, test == nil)
		}
		// Whoever tests a task or a release can see more than that.
		beside := r.Kind == kindRelease && test == nil || r.Kind == "" && test != nil && test.Environment == onBranch
		if r.Kind == kindRound && test == nil || beside && s.collects(r.Project) {
			sees := r
			req.Notice = func(i agents.Idea) (string, error) { return s.notice(&sees, t, i) }
		}
		before := r.spent()
		var err error
		if req.Session == "" && r.Agent != "codex" && !r.byAssist() {
			err = openDesktop(ctx, r.Agent)
		}
		if err == nil {
			err = start(ctx, req, func(ev agents.Event) {
				// A stopped turn can still say what it used, and nothing else.
				if ctx.Err() != nil && ev.Kind != "usage" {
					return
				}
				if ev.Kind == "limits" {
					s.reported(r.Agent, r.Binding, ev.Limits)
					return
				}
				if ev.Kind == "delta" {
					growing.add(ev.Text)
					return
				}
				edit(func(entry *run) {
					switch ev.Kind {
					case "session":
						if !req.ReadOnly {
							if peer != nil {
								peer.session = ev.Session
								t.thread = peer
							}
							t.personal.bind(ctx, ev.Recipient, ev.Current)
						}
						t.halt = ev.Stop
						entry.Reports = entry.Reports || entry.Session == ""
						entry.Session = ev.Session
					case "usage":
						entry.use(ev, before)
					default:
						entry.record(ev, time.Now().UTC())
					}
				})
			})
		}
		growing.flush()
		s.mu.Lock()
		t.personal.bind(nil, "", nil)
		t.thread = nil
		t.finishing = true
		s.computer.rest(r.ID)
		s.mu.Unlock()
		if err == nil && ctx.Err() == nil {
			if next, text := s.goOn(ctx, r.ID, t); next != nil {
				r, prompt = *next, text
				continue
			}
		}
		result := ""
		if test == nil && err == nil && ctx.Err() == nil {
			result = s.outcome(ctx, r.ID)
		} else if test != nil && test.Environment != onProduction {
			// Also after a stop: somebody can have merged the work during the test.
			result = s.outcome(s.Ctx, r.ID)
		}
		edit(func(entry *run) {
			now := time.Now().UTC()
			entry.Questions, entry.Waiting = nil, time.Time{}
			entry.repaired()
			closed := entry.closeTest(now, ctx.Err() != nil, err != nil)
			switch {
			case closed != nil:
				// The work is as finished as it was before, or more.
				entry.Status = cmp.Or(result, tests[closed.Environment])
				entry.endSubagents(now)
			case ctx.Err() != nil:
				entry.Status = "Stopped"
				entry.endSubagents(now)
				entry.passOver(now)
			case err != nil:
				entry.Status = "Failed"
				text := "The turn failed. Check the AI app and its sign-in before resuming."
				if errors.Is(err, agents.ErrOwnTools) {
					text = "The agent kept asking for tools of its own, which GateRook does not allow. Send a message to go on."
				}
				entry.Messages = append(entry.Messages, message{Role: "Status", Text: text, Time: now})
				entry.passOver(now)
			case len(entry.expired()) > 0:
				// The developer says whether the agent asks for the approval again.
				entry.Status, entry.Waiting = "Needs you", now
			default:
				entry.Status = result
			}
			entry.letGo(now)
			s.change(entry)
			entry.goesOn(t.stopped, err != nil && ctx.Err() == nil && (closed == nil || closed.State == blocked), now)
			// What GRAI records from now on finds a run without a turn.
			delete(s.turns, r.ID)
		})
		break
	}
	s.wakeAssist()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.turns[r.ID] == t {
		delete(s.turns, r.ID)
	}
}

// Retain the original pilot's single-checkout history. Private paths and
// baseline revisions live in the encrypted record, never in the run summary.
func (r *run) normalize() {
	if len(r.Grants) == 0 && len(r.Checkouts) == 0 && r.Directory != "" {
		r.Grants = []grant{{Folder: r.Folder, Directory: r.Directory, Root: r.Root, BaseSHA: r.BaseSHA}}
		r.Checkouts = []checkout{{ID: r.Folder, Name: r.Repository, Branch: r.Branch, Base: r.Base}}
	}
}
func (r *run) directories() []string {
	dirs := make([]string, 0, len(r.Grants))
	for _, g := range r.Grants {
		dirs = append(dirs, g.Directory)
	}
	return dirs
}
func overlaps(a, b string) bool {
	return a == b || strings.HasPrefix(a, b+string(filepath.Separator)) || strings.HasPrefix(b, a+string(filepath.Separator))
}
func (s *Service) reserved(st *state, except, path string) bool {
	for i := range st.Runs {
		other := &st.Runs[i]
		if other.ID == except || s.turns[other.ID] == nil && !s.publishing[other.ID] {
			continue
		}
		other.normalize()
		for _, g := range other.Grants {
			if overlaps(path, g.Directory) {
				return true
			}
		}
	}
	return false
}

// A project and a run hold at most this many repositories.
const maxFolders = 16

// A ticket title supplies the words of a branch name. Nothing in it can reach
// Git as an option, a path or another ref.
var branchName = regexp.MustCompile(`^update/[a-z0-9]+(?:-[a-z0-9]+)*$`)

// branchTaken also finds a name that differs in case, which many disks cannot
// tell apart, and one that Git keeps as a folder of other branches.
func branchTaken(heads map[string]string, branch string) bool {
	for name := range heads {
		if name = strings.ToLower(name); name == branch || strings.HasPrefix(name, branch+"/") {
			return true
		}
	}
	return false
}

// freeBranch is the one that the worktrees of a run share. It gets a number for a
// repository that has it already.
func (r *run) freeBranch(heads map[string]string) string {
	name := "update/" + strings.ToLower(r.ID)
	all := slices.Clone(r.Checkouts)
	for _, v := range r.Removed {
		all = append(all, v.Checkout)
	}
	if i := slices.IndexFunc(all, func(c checkout) bool { return !c.Direct }); i >= 0 {
		name = all[i].Branch
	}
	branch := name
	for n := 2; branchTaken(heads, branch); n++ {
		branch = name + "-" + strconv.Itoa(n)
	}
	return branch
}

// admit adds a folder to a run once its grant and its refs are checked. It
// creates nothing yet. A worktree gets a directory and a branch of its own. The
// developer may have read the name of the branch, which is never replaced then.
func (s *Service) admit(ctx context.Context, st *state, r *run, c selection, branch, suffix string) error {
	f, ok := st.granted(c.ID)
	if !ok {
		return denied
	}
	found, err := f.open(ctx)
	if err != nil {
		return explained(err)
	}
	// The developer chose what this folder was a moment ago.
	repo := found.Repository
	if plain := repo == nil; plain != (c.Base == "") || plain != (c.Head == "") || !plain && repo.Heads[c.Base] != c.Head {
		return stale
	}
	if found.Identity == "" {
		return denied
	}
	st.Roots[c.ID] = f.known(found)
	g := grant{Folder: c.ID, Directory: filepath.Join(s.Root, "checkouts", r.ID+"-"+suffix), Root: f.Path, BaseSHA: c.Head, Identity: found.Identity}
	if c.Direct || repo == nil {
		// Without branches there is nowhere else to work.
		if !c.Direct || s.closed(found) || repo != nil && overlaps(f.Path, s.Root) {
			return denied
		}
		if repo != nil && (repo.Dirty || repo.Branch != c.Base || repo.Head != c.Head) {
			return stale
		}
		g.Directory, branch = f.Path, c.Base
	} else {
		if branch == "" {
			branch = r.freeBranch(repo.Heads)
		}
		if g.exists() || branchTaken(repo.Heads, branch) {
			return stale
		}
	}
	return r.add(checkout{ID: c.ID, Name: f.Name, Base: c.Base, Branch: branch, Direct: c.Direct}, g)
}

// exists tells whether anything is where the repository is or was checked out.
func (g grant) exists() bool {
	_, err := os.Lstat(g.Directory)
	return !os.IsNotExist(err)
}

// add keeps the repositories of a run apart: each one is there once, and none
// lies in the folder of another.
func (r *run) add(c checkout, g grant) error {
	for _, other := range r.Grants {
		if other.Folder == g.Folder || g.Identity != "" && other.Identity == g.Identity || overlaps(other.Directory, g.Directory) {
			return denied
		}
	}
	r.Checkouts, r.Grants = append(r.Checkouts, c), append(r.Grants, g)
	return nil
}

// create makes the worktrees of the repositories from one on, or none of them.
func (r *run) create(ctx context.Context, from int) error {
	for i, c := range r.Checkouts[from:] {
		if err := c.create(ctx, r.Grants[from+i]); err != nil {
			r.discard(ctx, from, from+i)
			return err
		}
	}
	return nil
}

// create makes the worktree of a repository. An original folder only has to be
// as it was when it was checked.
func (c checkout) create(ctx context.Context, g grant) error {
	if c.plain() {
		if !g.here(ctx) {
			return stale
		}
		return nil
	}
	if c.Direct {
		repo, e := git.Inspect(ctx, g.Root)
		if e != nil || repo.Dirty || repo.Head != g.BaseSHA || repo.Branch != c.Base || repo.Identity() != g.Identity {
			return stale
		}
		return nil
	}
	if os.MkdirAll(filepath.Dir(g.Directory), 0700) != nil {
		return denied
	}
	repo, e := git.Prepare(ctx, g.Root, c.Base, g.BaseSHA, c.Branch, g.Directory)
	if e != nil || repo.Identity() != g.Identity {
		return stale
	}
	return nil
}

// discard takes back worktrees that were just made. Nobody has worked in them,
// and another attempt would need other names for their branches.
func (r *run) discard(ctx context.Context, from, to int) {
	for i, c := range r.Checkouts[from:to] {
		if g := r.Grants[from+i]; !c.Direct {
			git.Remove(context.WithoutCancel(ctx), g.Root, c.Branch, g.BaseSHA, g.Directory)
		}
	}
}

// intact tells whether a repository of a run is still as the run needs it.
func (st *state) intact(ctx context.Context, c checkout, g grant) error {
	if !st.gives(c, g) {
		return denied
	}
	if c.plain() {
		if !g.here(ctx) {
			return stale
		}
		return nil
	}
	repo, e := git.Inspect(ctx, g.Directory)
	if e != nil || repo.Branch != c.Branch || g.Identity != "" && repo.Identity() != g.Identity || c.Direct && repo.Head != g.BaseSHA {
		return stale
	}
	return nil
}

// settle makes later commands in new worktrees faster.
func (r *run) settle(ctx context.Context, from int) {
	var folders sync.WaitGroup
	for i, c := range r.Checkouts[from:] {
		if !c.Direct {
			folders.Go(func() { git.Settle(ctx, r.Grants[from+i].Directory) })
		}
	}
	folders.Wait()
}

// Resolve all grants and refs before creating the first worktree. A folder
// without branches has none, and only the developer can let an agent into it. Native
// consent is a separate trusted desktop field, never supplied by an agent.
// The run always works in the first folder of its project. The others are
// folders that the developer gave to the application, for this run alone or
// for the project.
func (s *Service) prepare(ctx context.Context, st *state, r *run, p command) error {
	r.Checkouts = []checkout{}
	r.Queued = []queued{}
	if p.Project == "" {
		if len(p.Checkouts) != 0 || p.DirectConfirmed {
			return denied
		}
		return nil
	}
	pr := st.project(p.Project)
	if pr == nil || pr.Revision != p.ProjectRevision || len(pr.Folders) == 0 {
		return stale
	}
	choices := p.Checkouts
	if len(choices) == 0 {
		choices = []selection{{ID: pr.Folders[0], Base: p.Base, Head: p.Head}}
	}
	if len(choices) > maxFolders || choices[0].ID != pr.Folders[0] {
		return denied
	}
	if p.Branch != "" && (len(p.Branch) > 72 || !branchName.MatchString(p.Branch)) {
		return invalid
	}
	for i, c := range choices {
		if c.Direct && !p.DirectConfirmed {
			return denied
		}
		if err := s.admit(ctx, st, r, c, p.Branch, strconv.Itoa(i)); err != nil {
			return err
		}
	}
	s.mu.Lock()
	shared := s.shares(st, r, 0)
	s.mu.Unlock()
	if shared {
		return busy
	}
	if err := r.create(ctx, 0); err != nil {
		return err
	}
	primary, g := r.Checkouts[0], r.Grants[0]
	r.Folder, r.Repository, r.Branch, r.Base = primary.ID, primary.Name, primary.Branch, primary.Base
	r.Root, r.Directory, r.BaseSHA = g.Root, g.Directory, g.BaseSHA
	return nil
}

// confirm looks again at what the folders of a prepared run depend on, because the developer can have changed the
// project or taken a folder back while Git worked. st gets what the look at the folders has told. The caller holds s.mu.
func (s *Service) confirm(st, checked *state, r *run, p command) error {
	if p.Project == "" {
		return nil
	}
	if pr := st.project(p.Project); pr == nil || pr.Revision != p.ProjectRevision {
		return stale
	}
	for i, c := range r.Checkouts {
		f, ok := st.granted(c.ID)
		if !ok || f.Path != r.Grants[i].Root {
			return denied
		}
		seen := checked.Roots[c.ID]
		f.Identity, f.Plain = seen.Identity, seen.Plain
		st.Roots[c.ID] = f
	}
	if s.shares(st, r, 0) {
		return busy
	}
	return nil
}

// look prepares the folders of a run for its next turn. Git needs a moment for each of them, so the run is held for that
// and everything else goes on. The caller releases it once the turn has begun, or does not.
func (s *Service) look(ctx context.Context, id, binding string, present func(*run) bool) ([]checkout, func(), error) {
	st, r, err := func() (*state, *run, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		st, _, err := s.read()
		if err != nil {
			return nil, nil, err
		}
		r := st.find(id)
		if !present(r) || r.Binding != "" && r.Binding != binding || s.turns[id] != nil || s.publishing[id] {
			return nil, nil, stale
		}
		if err := s.usable(st, r); err != nil {
			return nil, nil, err
		}
		s.hold(id)
		return st, r, nil
	}()
	if err != nil {
		return nil, nil, err
	}
	if err := st.back(ctx, r); err != nil {
		s.release(id)
		return nil, nil, err
	}
	return r.strays, func() { s.release(id) }, nil
}

// usable tells whether the developer still gives every folder of a run to it, and nobody else works in one of them. The
// caller holds s.mu.
func (s *Service) usable(st *state, r *run) error {
	r.normalize()
	if len(r.Checkouts) != len(r.Grants) {
		return denied
	}
	for i, c := range r.Checkouts {
		if g := r.Grants[i]; s.reserved(st, r.ID, g.Directory) || !st.gives(c, g) {
			return denied
		}
	}
	return nil
}

// back prepares each folder of a run and notes the ones that lack the work so far.
func (st *state) back(ctx context.Context, r *run) error {
	type look struct {
		complete bool
		err      error
	}
	looks := make([]look, len(r.Checkouts))
	var folders sync.WaitGroup
	for i, c := range r.Checkouts {
		folders.Go(func() { looks[i].complete, looks[i].err = st.ready(ctx, c, r.Grants[i]) })
	}
	folders.Wait()
	r.strays = nil
	for i, l := range looks {
		if l.err != nil {
			return l.err
		}
		if !l.complete {
			r.strays = append(r.strays, r.Checkouts[i])
		}
	}
	return nil
}

func (s *Service) resume(ctx context.Context, st *state, r *run) error {
	if err := s.usable(st, r); err != nil {
		return err
	}
	return st.back(ctx, r)
}

// strayed says that a folder of a run is not there anymore, or not what the developer gave.
var strayed = errors.New("FOLDER_CHANGED")

// ready prepares a repository of a run for the next turn. It has to be the one that the
// developer gave. What the agent has done in its own worktree, such as a merge on another
// commit, keeps no message from it. complete tells whether the folder has the work so far.
func (st *state) ready(ctx context.Context, c checkout, g grant) (complete bool, err error) {
	if !st.gives(c, g) {
		return false, denied
	}
	if c.plain() {
		if !g.here(ctx) {
			return false, strayed
		}
		return true, nil
	}
	repo, err := g.back(ctx, c)
	// The developer allowed edits on one branch of an original folder. New commits there change
	// nothing about that.
	if err != nil || c.Direct && (repo.Branch != c.Branch || !git.Holds(ctx, g.Directory, repo.Head, g.BaseSHA)) {
		return false, strayed
	}
	return c.on(ctx, repo), nil
}

// back brings the worktree of a run back to its branch, which the agent can have left to merge.
// An original folder stays as the developer has it.
func (g grant) back(ctx context.Context, c checkout) (git.Repository, error) {
	repo, err := git.Inspect(ctx, g.Directory)
	if err == nil && g.Identity != "" && repo.Identity() != g.Identity {
		err = strayed
	}
	if err != nil || c.Direct {
		return repo, err
	}
	return repo.Return(ctx, c.Branch)
}

// back does that before GateRook works with the branches itself.
func (r *run) back(ctx context.Context) {
	for c, g := range r.worktrees() {
		_, _ = g.back(ctx, c)
	}
}

// worktrees goes through the repositories in which the run has a branch of its own.
func (r *run) worktrees() iter.Seq2[checkout, grant] {
	r.normalize()
	return func(yield func(checkout, grant) bool) {
		for i, g := range r.Grants {
			if i < len(r.Checkouts) && !r.Checkouts[i].Direct && !r.Checkouts[i].plain() && !yield(r.Checkouts[i], g) {
				return
			}
		}
	}
}

// reopen is for new work. Merges from before a run could go on after them left no
// commit to compare with, so the next review shows all of the work again.
func (r *run) reopen() {
	for i, g := range r.Grants {
		if g.Merged == "" {
			r.Checkouts[i].Merged, r.Checkouts[i].Into = false, ""
		}
	}
}

// An app needs a moment to end, and the changes in a large repository take seconds to read.
const maxEnding = 20 * time.Second

// awaitEnd lets a message wait while the turn of a run ends. Only then it shows whether the
// turn is over or goes on, for example with an earlier message. A stop meanwhile counts for
// the message as well. The caller holds s.mu, which is free during the wait.
func (s *Service) awaitEnd(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, maxEnding)
	defer cancel()
	t := s.turns[id]
	for stopped := t != nil && t.stopped; t != nil && t.finishing; t = s.turns[id] {
		s.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-time.After(50 * time.Millisecond):
		}
		s.mu.Lock()
		if t.stopped != stopped {
			return stale
		}
		if ctx.Err() != nil {
			return busy
		}
	}
	return nil
}

var turnOver = errors.New("The turn is over. Nothing was queued.")

// Queue actions target the persisted recipient. A queued turn never changes
// accounts or answers a pending request. Its files are read now, because the access to them
// can end before it begins. The error is turnOver when no turn is left that a message could
// wait for.
func (s *Service) queue(ctx context.Context, p command) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.Queue {
		if err := s.awaitEnd(ctx, p.ID); err != nil {
			return nil, err
		}
	}
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	r := st.find(p.ID)
	if r == nil || !r.heard(p.Revision) || s.publishing[p.ID] || !p.Queue && len(p.Files) != 0 {
		return nil, stale
	}
	text := strings.TrimSpace(p.Text)
	var added, gone queued
	if p.Queue {
		if !validDraft(st, p, false) {
			return nil, stale
		}
		if p.Action != "" || text == "" {
			return nil, invalid
		}
		if s.turns[p.ID] == nil {
			return nil, turnOver
		}
		if len(r.Queued) >= 12 || !st.Connected[r.Agent] || r.Binding == "" || st.Bindings[r.Agent] != r.Binding {
			return nil, invalid
		}
		files, err := s.attach(p.Files)
		if err != nil {
			return nil, err
		}
		added = queued{ID: rand.Text(), Text: text}
		if err := s.keepFiles(&added, files); err != nil {
			return nil, err
		}
		r.Queued = append(r.Queued, added)
		if p.DraftID != "" {
			delete(st.Drafts, p.DraftID)
		}
	} else {
		i := slices.IndexFunc(r.Queued, func(q queued) bool { return q.ID == p.QueuedID })
		if i < 0 {
			return nil, stale
		}
		switch p.Action {
		case "cancel":
			gone = r.Queued[i]
			r.Queued = slices.Delete(r.Queued, i, i+1)
		case "first":
			q := r.Queued[i]
			copy(r.Queued[1:i+1], r.Queued[:i])
			r.Queued[0] = q
		case "edit":
			if text == "" {
				return nil, invalid
			}
			r.Queued[i].Text = text
		default:
			return nil, invalid
		}
	}
	size := 0
	for _, item := range st.Runs {
		for _, q := range item.Queued {
			size += len(q.Text)
		}
	}
	err = busy
	if size <= 96000 {
		r.Revision++
		r.Since = r.Revision
		r.Updated = time.Now().UTC()
		err = s.DB.Put("state", n, st)
	}
	if err != nil {
		s.dropFiles(added)
		return nil, err
	}
	s.dropFiles(gone)
	for _, id := range p.Files {
		delete(s.files, id)
	}
	if p.Queue {
		s.turns[p.ID].nudge()
	}
	return r.summary, nil
}

// listens tells whether a queued message can go to the agent of a turn. It waits beside an
// open question, which takes an answer. A request in GRAI waits on beside the conversation.
func (r *run) listens() bool {
	return r.Status == "Running" || r.Status == "Needs you" && len(r.Questions) == 0
}

// take hands the first queued message to a turn that goes on. One for another agent, and
// new words during a test, wait for the end of the turn as any other.
func (s *Service) take(job context.Context, own *run, t *turn) (string, []agents.Picture) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, r := s.live(job, own, t)
	if r == nil || len(r.Queued) == 0 || !r.listens() || r.Next != nil || r.testing() != nil || !st.Connected[r.Agent] || st.Bindings[r.Agent] != r.Binding {
		return "", nil
	}
	next := r.Queued[0]
	files, err := s.keptFiles(next)
	if err != nil {
		return "", nil
	}
	r.Updated = time.Now().UTC()
	r.Queued = r.Queued[1:]
	r.Driven = driven{}
	r.Messages = append(r.Messages, next.said(r.Updated))
	text := next.Text + r.tell() + files.text
	r.Revision++
	// With new words of the developer, the agent can ask again for what they did not allow.
	clear(t.refused)
	if s.DB.Put("state", n, st) != nil {
		return "", nil
	}
	_ = s.DB.Drop(queuedRecord(next.ID))
	return text, files.pictures
}

// Move one queued item to the transcript before dispatch. An interrupted
// process cannot replay that message when the application next starts. It goes
// out to the app and with the model that the run has by then: the run and the
// prompt of its next turn, or nil when there is none. An action that GRAI ran for
// the agent starts a turn as well, with the app that waits for it.
func (s *Service) advance(ctx context.Context, id string, t *turn) (*run, string) {
	st, _, err := s.read()
	if err != nil {
		return nil, ""
	}
	current := st.find(id)
	if current == nil || len(current.Queued) == 0 && !current.ran() {
		return nil, ""
	}
	// An approved action belongs to work that has begun already.
	if current.Ticket != "" && len(current.Queued) > 0 {
		if _, err := s.issue(ctx, current.Ticket); err != nil {
			return nil, ""
		}
	}
	// The run still belongs to this turn, so nobody else has to wait while Git looks at its folders.
	if current.normalize(); len(current.Checkouts) != len(current.Grants) || st.back(ctx, current) != nil {
		return nil, ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, ""
	}
	r := st.find(id)
	if r == nil || !r.listens() || r.Session == "" || len(r.Queued) == 0 && !r.ran() || s.turns[id] != t || ctx.Err() != nil {
		return nil, ""
	}
	r.Updated = time.Now().UTC()
	prompt := "Go on with the task."
	if len(r.Queued) > 0 {
		clear(t.refused)
		// New words end a test and the work on what it found.
		r.closeTest(r.Updated, false, false)
		r.repaired()
		s.change(r)
		r.Driven = driven{}
	} else if r.testing() != nil {
		prompt = "Go on with the test."
	}
	if !st.Connected[r.Agent] || r.Binding == "" || st.Bindings[r.Agent] != r.Binding || s.usable(st, r) != nil {
		return nil, ""
	}
	r.strays = current.strays
	if r.testing() == nil {
		r.reopen()
	}
	var next queued
	var files attached
	if len(r.Queued) > 0 {
		next = r.Queued[0]
		if files, err = s.keptFiles(next); err != nil {
			return nil, ""
		}
		prompt = next.Text
		if r.Session == "" {
			prompt = r.history() + prompt + st.surroundings(r)
		}
		r.Queued = r.Queued[1:]
		r.Messages = append(r.Messages, next.said(r.Updated))
	}
	prompt += r.tell() + files.text
	r.Revision++
	if s.DB.Put("state", n, st) != nil {
		return nil, ""
	}
	_ = s.DB.Drop(queuedRecord(next.ID))
	t.finishing, t.pictures = false, files.pictures
	return r, prompt
}
