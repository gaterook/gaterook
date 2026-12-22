package workspace

import (
	"context"
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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
}
type selection struct {
	ID, Base, Head string
	Direct         bool
}
type queued struct {
	ID   string `json:"id"`
	Text string `json:"text"`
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
	Mode       string     `json:"mode"`
	Status     string     `json:"status"`
	Updated    time.Time  `json:"updated"`
	Revision   int64      `json:"revision"`
	Tokens     int64      `json:"tokens"`
	Counts     *counts    `json:"counts,omitempty"`
	Usage      *usage     `json:"usage,omitempty"`
	Branch     string     `json:"branch"`
	Base       string     `json:"base"`
	Repository string     `json:"repository"`
}

// counts splits the reported tokens. Input includes cache reads and writes.
type counts struct {
	Input       int64  `json:"input"`
	Output      int64  `json:"output"`
	CacheReads  int64  `json:"cacheReads"`
	CacheWrites *int64 `json:"cacheWrites,omitempty"`
}

// usage is the last context reading that the agent reported for this model.
type usage struct {
	ContextLeft int64 `json:"contextLeft"`
	ContextSize int64 `json:"contextSize"`
}

// Context holds the task text sent with the developer's own words. Files holds
// the names of attached files, never their contents or paths.
type message struct {
	Role    string    `json:"role"`
	Text    string    `json:"text"`
	Time    time.Time `json:"time,omitzero"`
	Context string    `json:"context,omitempty"`
	Files   []string  `json:"files,omitempty"`
	// What the agent did before it wrote the text.
	Steps []agents.Step `json:"steps,omitempty"`
}

// A longer list says no more, and every reader of the conversation loads it.
const maxSteps = 100

type run struct {
	Binding string
	Grants  []grant
	summary
	Session, Directory, Root, Folder, BaseSHA string
	Messages                                  []message
	Plan                                      []agents.PlanStep
	Questions                                 []agents.Question
	Checks                                    map[string]checklist
}
type turn struct {
	personal  personalTurn
	finishing bool
	cancel    context.CancelFunc
	answer    chan map[string]string
}
type command struct {
	Checkouts                                                                  []selection
	DirectConfirmed                                                            bool
	Queue                                                                      bool
	QueuedID, Action                                                           string
	ID, Project, Ticket, Agent, Model, Effort, Mode, Text, Base, Head, DraftID string
	Branch                                                                     string
	Revision, DraftRevision, ProjectRevision                                   int64
	Files                                                                      []string
	Answers                                                                    map[string]string
}

const taskDraft = "task/"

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

// answered records a reply after the request it belongs to. A reviewed file
// change keeps only its first line. The compared text stays out of the history.
func answered(agent string, questions []agents.Question, reply map[string]string, consent bool, at time.Time) []message {
	list := make([]message, 0, 2*len(questions))
	for _, q := range questions {
		title := q.Title
		if consent {
			title = strings.SplitN(q.Title, "\n", 2)[0]
		}
		list = append(list, message{Role: agent, Text: title, Time: at}, message{Role: "You", Text: reply[q.ID], Time: at})
	}
	return list
}

func (s *Service) control(ctx context.Context, m string, raw []byte) (any, error) {
	var p command
	if ipc.Decode(raw, &p) != nil || utf8.RuneCountInString(p.Text) > 10000 {
		return nil, invalid
	}
	if m == "run.stop" || m == "run.answer" {
		s.mu.Lock()
		defer s.mu.Unlock()
		t := s.turns[p.ID]
		if t == nil || t.finishing && m == "run.answer" {
			return nil, stale
		}

		st, _, e := s.read()
		if e != nil {
			return nil, e
		}
		r := st.find(p.ID)
		if m == "run.stop" {
			if r == nil || r.Revision != p.Revision {
				return nil, stale
			}
			t.finishing = true
			t.answer = nil
			t.personal.bind(nil, "", nil)
			t.cancel()
			return true, nil
		}
		if r == nil || p.Revision != r.Revision || r.Status != "Needs you" || len(r.Questions) == 0 || len(p.Answers) != len(r.Questions) {
			return nil, stale
		}
		for _, q := range r.Questions {
			a := p.Answers[q.ID]
			if strings.HasPrefix(q.ID, "consent-") && a != "Approve" && a != "Deny" || strings.TrimSpace(a) == "" || len(a) > 8000 {
				return nil, invalid
			}
		}
		select {
		case t.answer <- p.Answers:
			t.answer = nil
			return true, nil
		default:
			return nil, stale
		}
	}
	if m == "run.send" && (p.Queue || p.Action != "") {
		return s.queue(p)
	}
	start := m == "run.start"
	st, _, e := s.read()
	if e != nil {
		return nil, e
	}
	if !validDraft(st, p, start) {
		return nil, stale
	}
	if !start {
		s.mu.Lock()
		blocked := s.publishing[p.ID] || s.turns[p.ID] != nil
		s.mu.Unlock()
		if blocked {
			return nil, busy
		}
		r := st.find(p.ID)
		if r == nil || r.Revision != p.Revision {
			return nil, stale
		}
		p.Agent = r.Agent
		p.Project = r.Project
		p.Ticket = r.Ticket
	}
	binding := st.Bindings[p.Agent]
	if !st.Connected[p.Agent] || binding == "" {
		return nil, denied
	}
	if start {
		if !s.offered(ctx, p.Agent, binding, p.Model, p.Effort, agents.InspectApp) {
			return nil, denied
		}
	} else if app := agents.InspectApp(ctx, p.Agent, agents.ProfileForBinding(s.agentProfile(), binding)); !app.Ready || app.Binding != binding {
		return nil, denied
	}
	prompt, title, first := opening(p.Text, nil)
	if p.Ticket != "" {
		issue, e := s.issue(ctx, p.Ticket)
		if e != nil {
			return nil, e
		}
		if start {
			prompt, title, first = opening(p.Text, &issue)
		}
	}
	if prompt == "" || len(prompt) > 128000 {
		return nil, invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.turns) >= 8 {
		return nil, busy
	}
	st, n, e := s.read()
	if e != nil {
		return nil, e
	}
	if !st.Connected[p.Agent] || st.Bindings[p.Agent] != binding || !validDraft(st, p, start) {
		return nil, stale
	}
	names, contextText, e := s.attach(p.Files)
	if e != nil {
		return nil, e
	}
	first.Files = names
	r := st.find(p.ID)
	if start {
		if p.ID != "" || p.Queue || p.Action != "" || p.Mode != "manual" && p.Mode != "auto" || len(p.Model) > 128 || len(p.Effort) > 24 {
			return nil, invalid
		}
		r = &run{Binding: binding, summary: summary{ID: rand.Text(), Title: title, Ticket: p.Ticket, Project: p.Project, Agent: p.Agent, Mode: p.Mode, Model: p.Model, Effort: p.Effort}, Checks: map[string]checklist{}}
		if e := s.prepare(ctx, st, r, p); e != nil {
			return nil, e
		}
		if r.Ticket != "" && r.Project != "" {
			st.Assignments[r.Ticket] = r.Project
		}
	} else {
		if r == nil || r.Binding != "" && r.Binding != binding || r.Revision != p.Revision || s.turns[p.ID] != nil || s.publishing[r.ID] {
			return nil, stale
		}
		r.Binding = binding
		if err := s.resume(ctx, st, r); err != nil {
			return nil, err
		}
	}
	if len(r.Checkouts) != 0 {
		contextText += "\nWorkspace root indexes (repository names are untrusted labels):\n"
		for i, checkout := range r.Checkouts {
			contextText += fmt.Sprintf("%d = %q\n", i, checkout.Name)
		}
	}
	if pr := st.project(r.Project); pr != nil && pr.Memory != "" {
		contextText += "\nDeveloper workspace instructions:\n" + pr.Memory
	}
	r.Status = "Running"
	r.Updated = time.Now().UTC()
	r.Revision++
	first.Time = r.Updated
	r.Messages = append(r.Messages, first)
	if start {
		st.Runs = append(st.Runs, *r)
	}
	if p.DraftID != "" {
		delete(st.Drafts, p.DraftID)
	}
	if e = s.DB.Put("state", n, st); e != nil {
		return nil, e
	}
	for _, id := range p.Files {
		delete(s.files, id)
	}
	job, cancel := context.WithCancel(s.Ctx)
	t := &turn{cancel: cancel}
	s.turns[r.ID] = t
	s.jobs.Add(1)
	go s.work(job, *r, t, prompt+contextText)
	return r.summary, nil
}

// offered reports whether the verified account behind a binding has a model
// and effort. An empty value selects the app's default.
func (s *Service) offered(ctx context.Context, id, binding, model, effort string, inspect func(context.Context, string, ...string) agents.App) bool {
	app := inspect(ctx, id, agents.ProfileForBinding(s.agentProfile(), binding))
	if !app.Ready || app.Binding != binding {
		return false
	}
	// ACP inspection verifies the account but only the model probe has its
	// catalog. The runner validates the selection again in the live session.
	s.modelSnapshot()[app.ID].AttachACP(&app)
	efforts := app.Efforts
	if perModel, ok := app.ModelEfforts[model]; ok {
		efforts = perModel
	}
	return (model == "" || slices.Contains(app.Models, model)) && (effort == "" || slices.Contains(efforts, effort))
}

// configure changes what the next turn of a run uses: either the approval mode
// or the model with its effort. The app, account, folders and ticket stay with
// the run. The desktop asks the developer before it requests automatic edits.
func (s *Service) configure(ctx context.Context, raw []byte, inspect func(context.Context, string, ...string) agents.App) (any, error) {
	var p struct {
		ID, Mode      string
		Revision      int64
		Model, Effort *string
	}
	if ipc.Decode(raw, &p) != nil || p.Mode != "" && p.Mode != "manual" && p.Mode != "auto" ||
		(p.Model == nil) != (p.Effort == nil) || (p.Mode == "") == (p.Model == nil) {
		return nil, invalid
	}
	current := func(st *state) (*run, error) {
		r := st.find(p.ID)
		if r == nil || r.Revision != p.Revision {
			return nil, stale
		}
		if s.turns[r.ID] != nil || s.publishing[r.ID] {
			return nil, busy
		}
		if !st.Connected[r.Agent] || r.Binding == "" || st.Bindings[r.Agent] != r.Binding {
			return nil, denied
		}
		return r, nil
	}
	if p.Model != nil {
		s.mu.Lock()
		st, _, err := s.read()
		var agent, binding string
		if err == nil {
			var r *run
			if r, err = current(st); err == nil {
				agent, binding = r.Agent, r.Binding
			}
		}
		s.mu.Unlock()
		if err != nil {
			return nil, err
		}
		if !s.offered(ctx, agent, binding, *p.Model, *p.Effort, inspect) {
			return nil, denied
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	r, err := current(st)
	if err != nil {
		return nil, err
	}
	if p.Model != nil {
		if r.Model != *p.Model {
			r.Usage = nil
		}
		r.Model, r.Effort = *p.Model, *p.Effort
	} else {
		r.Mode = p.Mode
	}
	r.Revision++
	if err := s.DB.Put("state", n, st); err != nil {
		return nil, err
	}
	return r.summary, nil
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
		if m.Role == "You" {
			return m.Time
		}
	}
	return time.Time{}
}

// record applies one agent event to the stored run.
func (r *run) record(ev agents.Event, at time.Time) {
	switch ev.Kind {
	case "usage":
		r.Tokens, r.Counts = ev.TotalTokens, nil
		if ev.InputTokens > 0 || ev.OutputTokens > 0 {
			r.Counts = &counts{ev.InputTokens, ev.OutputTokens, ev.CachedTokens, ev.CacheWrites}
		}
		if ev.ContextUsed > 0 && ev.ContextUsed <= ev.ContextWindow {
			r.Usage = &usage{ev.ContextWindow - ev.ContextUsed, ev.ContextWindow}
		}
	case "plan":
		r.Plan = ev.Plan
	case "message", "status", "delta":
		if ev.Text == "" {
			return
		}
		role := r.Agent
		if ev.Kind == "status" {
			role = "Status"
		}
		last := len(r.Messages) - 1
		if last >= 0 && r.Messages[last].Role == role && (ev.Kind == "delta" || r.Messages[last].Text == "") {
			r.Messages[last].Text += ev.Text
		} else {
			r.Messages = append(r.Messages, message{Role: role, Text: ev.Text, Time: at})
		}
	case "step":
		step := *ev.Step
		if len(r.Checkouts) > 1 && step.Kind != "used" && step.Root < len(r.Checkouts) {
			step.Name = r.Checkouts[step.Root].Name + "/" + step.Name
		}
		step.Root = 0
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

func (s *Service) work(ctx context.Context, r run, t *turn, prompt string) {
	defer s.jobs.Done()
	defer t.cancel()
	edit := func(fn func(*run)) bool {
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
	req := agents.Request{Binding: r.Binding, Directories: r.directories(), Profile: agents.ProfileForBinding(s.agentProfile(), r.Binding), Agent: r.Agent, Directory: r.Directory, Session: r.Session, Model: r.Model, Effort: r.Effort, Mode: r.Mode, Prompt: prompt, Services: &grai.Client{Profile: s.Root}}
	if r.Agent == "codex" {
		req.Browser = s.browser(ctx, r.ID, t)
	}
	req.Sites = s.useSites(ctx, r.ID, t)
	var asking sync.Mutex
	ask := func(ctx context.Context, provided []agents.Question, consent bool) (map[string]string, error) {
		if !asking.TryLock() {
			return nil, busy
		}
		defer asking.Unlock()
		questions := slices.Clone(provided)
		for i := range questions {
			questions[i].ID = "ask-" + rand.Text()
			if consent {
				questions[i].ID = "consent-" + rand.Text()
			}
		}

		answers := make(chan map[string]string, 1)
		if !edit(func(entry *run) { entry.Status = "Needs you"; entry.Questions = questions; t.answer = answers }) {
			return nil, stale
		}
		select {
		case reply := <-answers:
			if !edit(func(entry *run) {
				entry.Status = "Running"
				entry.Questions = nil
				entry.Messages = append(entry.Messages, answered(entry.Agent, questions, reply, consent, time.Now().UTC())...)
			}) {
				return nil, stale
			}
			resolved := make(map[string]string, len(questions))
			for i, q := range questions {
				resolved[provided[i].ID] = reply[q.ID]
			}
			return resolved, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	req.Ask = func(ctx context.Context, questions []agents.Question) (map[string]string, error) {
		return ask(ctx, questions, false)
	}
	req.Confirm = func(ctx context.Context, title, before, after string) bool {
		if len(before)+len(after) > 160000 {
			return false
		}
		id := rand.Text()
		answer, e := ask(ctx, []agents.Question{{ID: id, Title: "Review file change: " + title + "\nBefore\n" + before + "\nAfter\n" + after, Options: []string{"Deny", "Approve"}}}, true)
		return e == nil && answer[id] == "Approve" && ctx.Err() == nil
	}
	if r.Session == "" {
		var folders sync.WaitGroup
		for i, c := range r.Checkouts {
			if !c.Direct {
				folders.Go(func() { git.Settle(ctx, r.Grants[i].Directory) })
			}
		}
		folders.Wait()
	}
	for {
		var err error
		if req.Session == "" && r.Agent != "codex" {
			err = agents.LaunchDesktop(ctx, r.Agent)
		}
		if err == nil {
			err = agents.Run(ctx, req, func(ev agents.Event) {
				if ctx.Err() != nil {
					return
				}
				edit(func(entry *run) {
					if ev.Kind == "session" {
						t.personal.bind(ctx, ev.Recipient, ev.Current)
						entry.Session = ev.Session
						return
					}
					entry.record(ev, time.Now().UTC())
				})
			})
		}
		s.mu.Lock()
		t.personal.bind(nil, "", nil)
		t.finishing = true
		s.mu.Unlock()
		if err == nil && ctx.Err() == nil {
			if prompt, session, ok := s.advance(ctx, r.ID, t); ok {
				req.Session = session
				req.Prompt = prompt
				req.Services = &grai.Client{Profile: s.Root}
				continue
			}
		}
		result := ""
		if err == nil && ctx.Err() == nil {
			result = s.outcome(ctx, r.ID)
		}
		edit(func(entry *run) {
			entry.Questions = nil
			switch {
			case ctx.Err() != nil:
				entry.Status = "Stopped"
			case err != nil:
				entry.Status = "Failed"
				entry.Messages = append(entry.Messages, message{Role: "Status", Text: "The turn failed. Check the AI app and its sign-in before resuming.", Time: time.Now().UTC()})
			default:
				entry.Status = result
			}
		})
		break
	}
	s.mu.Lock()
	delete(s.turns, r.ID)
	s.mu.Unlock()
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

// Resolve all grants and refs before creating the first worktree. Native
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
	// The developer read this name before the start, so it is never replaced.
	newBranch := p.Branch
	if newBranch == "" {
		newBranch = "update/" + strings.ToLower(r.ID)
	}
	if len(newBranch) > 72 || !branchName.MatchString(newBranch) {
		return invalid
	}
	seen := map[string]bool{}
	parent := filepath.Join(s.Root, "checkouts")
	for i, c := range choices {
		f, ok := st.granted(c.ID)
		if !ok || c.Base == "" || c.Head == "" || c.Direct && !p.DirectConfirmed {
			return denied
		}
		repo, err := git.Inspect(ctx, f.Path)
		if err != nil || repo.Heads[c.Base] != c.Head {
			return stale
		}
		key := repo.Identity()
		if key == "" || key != f.Identity || seen[key] {
			return denied
		}
		seen[key] = true
		branch := newBranch
		dir := filepath.Join(parent, fmt.Sprintf("%s-%d", r.ID, i))
		if c.Direct {
			if repo.Dirty || repo.Branch != c.Base || repo.Head != c.Head || overlaps(f.Path, s.Root) {
				return denied
			}
			if s.reserved(st, r.ID, f.Path) {
				return busy
			}
			dir = f.Path
			branch = c.Base
		} else {
			if _, e := os.Lstat(dir); !os.IsNotExist(e) || branchTaken(repo.Heads, branch) {
				return stale
			}
		}
		for _, previous := range r.Grants {
			if overlaps(previous.Directory, dir) {
				return denied
			}
		}
		r.Checkouts = append(r.Checkouts, checkout{ID: c.ID, Name: f.Name, Base: c.Base, Branch: branch, Direct: c.Direct})
		r.Grants = append(r.Grants, grant{Folder: c.ID, Directory: dir, Root: f.Path, BaseSHA: c.Head, Identity: key})
	}
	for i, c := range r.Checkouts {
		g := r.Grants[i]
		if c.Direct {
			repo, e := git.Inspect(ctx, g.Root)
			if e != nil || repo.Dirty || repo.Head != g.BaseSHA || repo.Branch != c.Base || repo.Identity() != g.Identity {
				return stale
			}
			continue
		}
		if os.MkdirAll(parent, 0700) != nil {
			return denied
		}
		repo, e := git.Prepare(ctx, g.Root, c.Base, g.BaseSHA, c.Branch, g.Directory)
		if e != nil || repo.Identity() != g.Identity {
			return stale
		}
	}
	primary, g := r.Checkouts[0], r.Grants[0]
	r.Folder, r.Repository, r.Branch, r.Base = primary.ID, primary.Name, primary.Branch, primary.Base
	r.Root, r.Directory, r.BaseSHA = g.Root, g.Directory, g.BaseSHA
	return nil
}

func (s *Service) resume(ctx context.Context, st *state, r *run) error {
	r.normalize()
	if len(r.Checkouts) != len(r.Grants) {
		return denied
	}
	for i, c := range r.Checkouts {
		g := r.Grants[i]
		if g.Folder != c.ID || st.Roots[c.ID].Path != g.Root || g.Identity != "" && st.Roots[c.ID].Identity != g.Identity || s.reserved(st, r.ID, g.Directory) {
			return denied
		}
		repo, e := git.Inspect(ctx, g.Directory)
		if e != nil || repo.Branch != c.Branch || g.Identity != "" && repo.Identity() != g.Identity || c.Direct && repo.Head != g.BaseSHA {
			return stale
		}
		// Merges from before a run could go on after them left no commit to compare
		// with. The next review shows all of the work again.
		if g.Merged == "" {
			r.Checkouts[i].Merged, r.Checkouts[i].Into = false, ""
		}
	}
	return nil
}

// Queue actions target the persisted recipient. A queued turn never changes
// accounts, implicitly reuses an attachment or answers a pending request.
func (s *Service) queue(p command) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	r := st.find(p.ID)
	if r == nil || r.Revision != p.Revision || s.publishing[p.ID] || len(p.Files) != 0 {
		return nil, stale
	}
	text := strings.TrimSpace(p.Text)
	if p.Queue {
		if !validDraft(st, p, false) {
			return nil, stale
		}
		if p.Action != "" || text == "" || len(r.Queued) >= 12 || s.turns[p.ID] == nil || s.turns[p.ID].finishing || !st.Connected[r.Agent] || r.Binding == "" || st.Bindings[r.Agent] != r.Binding || r.Status != "Running" {
			return nil, invalid
		}
		r.Queued = append(r.Queued, queued{rand.Text(), text})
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
	if size > 96000 {
		return nil, busy
	}
	r.Revision++
	r.Updated = time.Now().UTC()
	return r.summary, s.DB.Put("state", n, st)
}

// Move one queued item to the transcript before dispatch. An interrupted
// process cannot replay that message when the application next starts.
func (s *Service) advance(ctx context.Context, id string, t *turn) (string, string, bool) {
	st, _, err := s.read()
	if err != nil {
		return "", "", false
	}
	current := st.find(id)
	if current == nil || len(current.Queued) == 0 {
		return "", "", false
	}
	if current.Ticket != "" {
		if _, err := s.issue(ctx, current.Ticket); err != nil {
			return "", "", false
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return "", "", false
	}
	r := st.find(id)
	if r == nil || r.Status != "Running" || r.Session == "" || len(r.Queued) == 0 || s.turns[id] != t || !st.Connected[r.Agent] || r.Binding == "" || st.Bindings[r.Agent] != r.Binding || s.resume(ctx, st, r) != nil || ctx.Err() != nil {
		return "", "", false
	}
	text := r.Queued[0].Text
	r.Queued = r.Queued[1:]
	r.Updated = time.Now().UTC()
	r.Messages = append(r.Messages, message{Role: "You", Text: text, Time: r.Updated})
	r.Revision++
	if s.DB.Put("state", n, st) != nil {
		return "", "", false
	}
	t.finishing = false
	return text, r.Session, true
}
