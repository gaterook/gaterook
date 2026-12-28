// Package workspace orchestrates the desktop use cases. Provider credentials and
// agent resume handles have no renderer representation. The renderer shows where
// a folder is, but it names folders only by their identifiers.
package workspace

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"maps"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/appversion"
	"github.com/gaterook/gaterook/backend/internal/grai"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/migration"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

var (
	invalid = ipc.Invalid
	denied  = errors.New("DENIED")
	stale   = errors.New("STALE")
	busy    = errors.New("BUSY")
)

type Service struct {
	hub         serviceMonitor
	indexMu     sync.Mutex
	indexing    map[string]*indexJob
	modelProbes sync.Map
	models      modelCache
	usageRead   map[string]time.Time
	publishing  map[string]bool
	surveyed    time.Time
	released    chan struct{}
	trackersMu  sync.Mutex
	tickets     knownTickets
	pending     publication
	drafts      drafting
	driver      driver
	driving     sync.Once
	pilot       pilot
	desk        ticketDesk
	// step runs one command of a release. A test has its own.
	step         func(ctx context.Context, private []string, dir, command string) (string, error)
	mapping      *draftJob
	DB           *store.Store
	Root, Legacy string
	Ctx          context.Context
	mu           sync.Mutex
	turns        map[string]*turn
	files        map[string]attachment
	// The memories that were read, and the entries that the developer can bring back.
	books   map[string]*book
	deleted map[string][]deletedEntry
	// download reads a picture of a ticket. Without it the ticket system itself does.
	download func(ctx context.Context, bindings []trackers.Binding, ticket, file string, limit int64) ([]byte, error)
	sites    siteDesk
	computer computerDesk
	tools    tools
	serves   func(context.Context, int) (bool, error)
	// The requests in GRAI that somebody follows. A test follows them itself.
	watched map[string]bool
	follow  func(context.Context, string, grai.Request, func(string))
	jobs    sync.WaitGroup
}
type Project struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Folders []string `json:"folders"`
	Sources []string `json:"sources"`
	// Local base branches by folder ID. With no entry, new runs follow the checkout.
	DefaultBranches map[string]string `json:"defaultBranches,omitempty"`
	// The next three narrow which Jira tickets are suggested. An empty one lets
	// every ticket through. None of them gives access to a ticket.
	Assignee string `json:"assignee"`
	Status   string `json:"status"`
	Keyword  string `json:"keyword"`
	Memory   string `json:"memory"`
	Revision int64  `json:"revision"`
}
type folder struct {
	Path, Name, Identity string
	// Plain is what the last look at the folder said. Lists show it.
	Plain bool
}

// undecided stands in an unsent message for a project that the person still has to choose.
const undecided = "?"

type draft struct {
	Text     string `json:"text"`
	Project  string `json:"project"`
	Ticket   string `json:"ticket"`
	Agent    string `json:"agent"`
	Model    string `json:"model"`
	Effort   string `json:"effort"`
	Fast     bool   `json:"fast,omitempty"`
	Ultra    bool   `json:"ultra,omitempty"`
	Mode     string `json:"mode"`
	Revision int64  `json:"revision"`
}
type state struct {
	Started  bool
	Projects []Project
	Roots    map[string]folder
	// Trusted holds the developer's answer about a folder. When it is true, the
	// agents of every run can reach the folder. Without one the folder is asked
	// about when it is chosen next.
	Trusted     map[string]bool
	Connected   map[string]bool
	Bindings    map[string]string
	Drafts      map[string]draft
	Assignments map[string]string
	// The apps of this computer that agents may use in every run, and whether the developer
	// turned off their use.
	Apps    []savedApp `json:",omitempty"`
	AppsOff bool       `json:",omitempty"`
	// The domains that no agent may use in the browser of a run.
	Blocked []string `json:",omitempty"`
	Runs    []run
	// The worktrees of deleted runs that are still on the disk, and the sessions without a run
	// that an AI app can still have a record of.
	Discarded []worktree `json:",omitempty"`
	Recorded  []record   `json:",omitempty"`
	// Cleared is true once Recorded has got what earlier builds had left, and PicturesCleared once
	// the pictures are gone that they had left of deleted runs. A state that is new has nothing to
	// do with them.
	Cleared         bool `json:",omitempty"`
	PicturesCleared bool `json:",omitempty"`
}

func (s *Service) read() (*state, int64, error) {
	st := &state{Projects: []Project{}, Roots: map[string]folder{}, Trusted: map[string]bool{}, Connected: map[string]bool{}, Bindings: map[string]string{}, Drafts: map[string]draft{}, Assignments: map[string]string{}, Runs: []run{}}
	n, e := s.DB.Get("state", st)
	st.Cleared, st.PicturesCleared = st.Cleared || n == 0, st.PicturesCleared || n == 0
	for id := range st.Connected {
		if st.Bindings[id] == "" {
			st.Connected[id] = false
		}
	}
	return st, n, e
}
func (s *Service) Recover() error {
	s.turns = make(map[string]*turn)
	s.files = make(map[string]attachment)
	s.sites, s.computer = newSiteDesk(), newComputerDesk()
	s.driver, s.pilot = newDriver(), newPilot()
	if s.step == nil {
		s.step = agents.RunStep
	}
	s.fence()
	if err := s.recoverReleases(); err != nil {
		return err
	}
	st, n, e := s.read()
	if e != nil {
		return e
	}
	s.sites.blocked = st.Blocked
	s.restoreModels(st)
	s.restoreTickets()
	dirty, now := false, time.Now().UTC()
	for i := range st.Runs {
		r := &st.Runs[i]
		// Version 3 began with one number for each app that a run had left.
		for _, agent := range slices.Sorted(maps.Keys(r.Earlier)) {
			r.Parts = append(r.Parts, part{Agent: agent, amount: amount{Tokens: r.Earlier[agent], Updated: r.Updated}})
			dirty = true
		}
		r.Earlier = nil
		if r.correct() {
			dirty = true
		}
		// The question about an expired request has no turn, so it stays.
		if r.Status == "Running" || r.Status == "Needs you" && r.again(now) == nil {
			r.Status = "Interrupted"
			if t := r.closeTest(now, true, false); t != nil {
				r.Status = tests[t.Environment]
			}
			r.repaired()
			r.Questions, r.Waiting = nil, time.Time{}
			r.passOver(now)
			r.letGo(now)
			s.change(r)
			r.goesOn(false, false, now)
			r.Revision++
			dirty = true
		}
	}
	if dirty {
		if e := s.DB.Put("state", n, st); e != nil {
			return e
		}
	}
	if len(st.Discarded) > 0 {
		s.jobs.Go(func() { s.sweep(st.Discarded) })
	}
	s.forget(st.Recorded)
	if !st.Cleared {
		s.forgetOthers(st)
	}
	if !st.PicturesCleared {
		s.clearPictures(st)
	}
	return nil
}
func (s *Service) Wait() { s.tools.end(); s.jobs.Wait() }
func (st *state) project(id string) *Project {
	for i := range st.Projects {
		if st.Projects[i].ID == id {
			return &st.Projects[i]
		}
	}
	return nil
}
func (st *state) find(id string) *run {
	for i := range st.Runs {
		if st.Runs[i].ID == id {
			return &st.Runs[i]
		}
	}
	return nil
}

// granted finds a folder that the developer picked or dropped in the native window.
func (st *state) granted(id string) (folder, bool) {
	f, ok := st.Roots[id]
	if id == "" || !ok || f.Path == "" || f.Identity == "" {
		return folder{}, false
	}
	return f, true
}

// runView is a run as the window sees it. The flags exist only here.
type runView struct {
	summary
	Account     string  `json:"account,omitempty"`
	NextAccount string  `json:"nextAccount,omitempty"`
	Shares      []share `json:"shares,omitempty"`
	// Since tells what was used from each of the last days on, once there are
	// several. The shares say it for themselves.
	Since []amount `json:"since,omitempty"`
	// Removed has the repositories that left the run and can come back.
	Removed []checkout `json:"removed,omitempty"`
	// Unmeasured is true until the choice that goes on has reported its usage.
	Unmeasured      bool      `json:"unmeasured,omitempty"`
	Messages        int       `json:"messages"`
	Asked           time.Time `json:"asked,omitzero"`
	Waits           *wait     `json:"waits,omitempty"`
	Test            *testLine `json:"test,omitempty"`
	AccountMismatch bool      `json:"accountMismatch,omitempty"`
	// How far the plan of unfinished work is.
	Steps *progress `json:"steps,omitempty"`
	// The actions of GateRook that fit the finished work, as its agent sees it.
	Fits []string `json:"fits,omitzero"`
	// What Assist does with the run.
	Assist *assistLine `json:"assist,omitempty"`
}

func (st *state) view(r *run, accounts map[string]string) runView {
	answers, binding := r.next()
	v := runView{summary: r.shown(), Account: accounts[r.owner()], NextAccount: accounts[r.NextBinding], Shares: r.shares(accounts), Messages: r.said(), Asked: r.asked(), Waits: r.waits(), Test: r.lastTest(), Steps: r.progress(), Fits: r.fitting(), Assist: r.assisted(),
		AccountMismatch: st.Connected[answers.Agent] && binding != "" && binding != st.Bindings[answers.Agent],
		Unmeasured:      r.Next != nil || r.Previous != nil || len(r.Parts) > 0 && r.Tokens == 0 && r.Cost == nil && r.Usage == nil}
	for _, away := range r.Removed {
		v.Removed = append(v.Removed, away.Checkout)
	}
	if len(v.Shares) > 0 {
		var all spent
		for _, s := range v.Shares {
			all = all.plus(s.spent())
		}
		v.Tokens, v.Counts, v.Cost = all.tokens, all.counts, all.cost
	} else if len(r.Past) > 0 {
		v.Since = since([]part{r.session()})
	}
	if r.Next != nil {
		// The context that is left belongs to the app that goes.
		v.Usage = nil
	}
	return v
}
func (st *state) snapshot(legacy string, accounts map[string]string) map[string]any {
	folders, plain := map[string]string{}, map[string]bool{}
	for _, p := range st.Projects {
		for _, id := range p.Folders {
			folders[id] = st.Roots[id].Name
			if st.Roots[id].Plain {
				plain[id] = true
			}
		}
	}
	list := []runView{}
	for i := range st.Runs {
		list = append(list, st.view(&st.Runs[i], accounts))
	}
	return map[string]any{"appVersion": appversion.Version, "started": st.Started, "projects": st.Projects, "folders": folders, "plain": plain, "drafts": st.Drafts, "assignments": st.Assignments, "connected": st.Connected, "runs": list, "migration": migration.Detect(legacy)}
}

// ask reads something from a ticket system. Neither another question nor a change waits for the answer.
func (s *Service) ask(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var about struct{ ID, URL string }
	if json.Unmarshal(raw, &about) != nil {
		return nil, invalid
	}
	var list []trackers.Binding
	if method == "issue.resolve" {
		if _, err := s.DB.Get("bindings", &list); err != nil {
			return nil, err
		}
		about.ID = trackers.AccountAt(about.URL, list)
	} else if about.ID == "" {
		return nil, invalid
	}
	if about.ID != "" {
		var err error
		if list, err = s.trackerAccounts(ctx, about.ID); err != nil {
			return nil, err
		}
	}
	res, err := trackers.Execute(ctx, method, raw, list)
	if err != nil {
		return nil, err
	}
	if about.ID != "" {
		if err := s.sameAccount(list, about.ID); err != nil {
			return nil, err
		}
	}
	return res.View, nil
}
func (s *Service) binding(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "issue.list", "issue.fields", "issue.get", "issue.resolve":
		return s.ask(ctx, method, raw)
	}
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	var list []trackers.Binding
	n, e := s.DB.Get("bindings", &list)
	if e != nil {
		return nil, e
	}
	switch method {
	case "integration.result", "issue.create", "issue.edit", "issue.transition", "comment.create", "comment.edit":
		var key struct{ ID string }
		if json.Unmarshal(raw, &key) != nil || key.ID == "" {
			return nil, invalid
		}
		if n, e = s.refreshTracker(ctx, list, n, key.ID); e != nil {
			return nil, e
		}
	}
	res, e := trackers.Execute(ctx, method, raw, list)
	if e != nil {
		return nil, e
	}
	if strings.HasPrefix(method, "integration.") && trackers.Mutates(method) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if e = s.DB.Put("bindings", n, res.Bindings); e != nil {
			return nil, e
		}
	} else if rev, e := s.DB.Get("bindings", &list); e != nil || rev != n {
		return nil, stale
	}
	return res.View, nil
}

// issue reads a ticket, which also proves that its account can still see it.
func (s *Service) issue(ctx context.Context, id string) (trackers.Issue, error) {
	if s.desk.read != nil {
		return s.desk.read(ctx, id)
	}
	list, err := s.trackerAccounts(ctx, id)
	if err != nil {
		return trackers.Issue{}, err
	}
	issue, err := trackers.Read(ctx, list, id)
	if err != nil {
		return issue, err
	}
	if err := s.sameAccount(list, id); err != nil {
		return trackers.Issue{}, err
	}
	return issue, nil
}

func (s *Service) Handle(ctx context.Context, m string, b json.RawMessage) (any, error) {
	switch m {
	case "private.integration.signin":
		return s.trackerSignIn(ctx, b, trackers.BrowserSignIn)
	case "integration.cancel":
		return s.cancelTracker(ctx, b)
	case "migration.verify":
		return nil, denied
	case "migration.trackers":
		if ipc.Decode(b, &struct{}{}) != nil {
			return nil, invalid
		}
		return migration.ListTrackers(s.DB)
	case "private.migration.verify":
		var req struct{ ID, Scope string }
		if ipc.Decode(b, &req) != nil || req.ID == "" || req.Scope == "" {
			return nil, invalid
		}
		s.trackersMu.Lock()
		defer s.trackersMu.Unlock()
		if err := migration.ActivateTracker(ctx, s.DB, req.ID, req.Scope); err != nil {
			return nil, err
		}
		return true, nil
	case "private.migration.transfer":
		var req migration.Request
		if ipc.Decode(b, &req) != nil {
			return nil, invalid
		}
		if !s.trackersMu.TryLock() {
			return nil, busy
		}
		defer s.trackersMu.Unlock()
		if err := migration.Launch(ctx, s.DB, s.Legacy, s.Root, req); err != nil {
			return nil, err
		}
		return migration.WithResults(s.DB, migration.Inspect(ctx, s.Legacy))
	case "migration.items", "migration.archive":
		var input struct {
			ID     string
			Cursor int
		}
		if ipc.Decode(b, &input) != nil || (m == "migration.items") != (input.ID != "") {
			return nil, invalid
		}
		return migration.Archive(s.DB, input.ID, input.Cursor)
	case "agent.models":
		var req struct{ ID string }
		if ipc.Decode(b, &req) != nil || !agents.Supported(req.ID) {
			return nil, invalid
		}
		return s.agentModels(ctx, req.ID, agents.RefreshModels)
	case "usage.refresh":
		return s.refreshUsage(ctx, b, agents.ReadUsage)
	case "private.agent.inspect":
		var req struct{ ID string }
		if ipc.Decode(b, &req) != nil || !agents.Supported(req.ID) {
			return nil, invalid
		}
		return agents.InspectApp(ctx, req.ID, s.agentProfile()), nil
	case "migration.transfer", "agent.install", "agent.open", "agent.cancel", "agent.switch", "program.install", "github.signin":
		return nil, denied
	case "private.program.offer", "private.program.install", "private.github.begin", "private.github.finish", "private.github.cancel":
		return s.program(ctx, m, b)
	case "private.agent.install":
		var req struct{ ID string }
		if ipc.Decode(b, &req) != nil || !agents.Supported(req.ID) {
			return nil, invalid
		}
		return s.tools.install(ctx, s.Ctx, "agent/"+req.ID, func(ctx context.Context, _ string) error { return agents.Install(ctx, req.ID) })
	case "private.agent.launch":
		var req struct{ ID string }
		if ipc.Decode(b, &req) != nil || !slices.Contains([]string{"claude-desktop", "cursor", "antigravity", "copilot"}, req.ID) {
			return nil, invalid
		}
		if agents.LaunchDesktop(ctx, req.ID) != nil {
			return nil, denied
		}
		return true, nil
	case "private.repository.path":
		var input struct{ ID string }
		if ipc.Decode(b, &input) != nil {
			return nil, invalid
		}
		st, _, err := s.read()
		if err != nil {
			return nil, err
		}
		// A run can work in a folder that belongs to no project.
		f, ok := st.granted(input.ID)
		if !ok {
			return nil, denied
		}
		return f.Path, nil
	case "instructions.read", "instructions.save":
		return s.instructions(ctx, m, b)
	case "repository.index", "repository.search":
		return s.index(ctx, m, b)
	case "repository.origins":
		return s.origins(ctx, b)
	case "repository.folders":
		return s.folders(b)
	case "repository.trust":
		return s.trust(ctx, b)
	case "private.access.inspect", "private.access.arm", "private.access.poll", "private.access.finish", "private.access.stop":
		return s.personal(m, b)
	case "private.sites.next", "private.sites.finish", "private.sites.revoke", "private.sites.settings", "private.sites.save":
		return s.site(ctx, m, b)
	case "private.page.ask", "private.page.wait":
		return s.pageCall(ctx, m, b)
	case "private.computer.next", "private.computer.finish", "private.computer.answer", "private.computer.revoke", "private.computer.page", "private.computer.settings", "private.computer.save":
		return s.computerCall(ctx, m, b)
	case "agent.locate":
		var req struct{ ID, Path string }
		if ipc.Decode(b, &req) != nil || req.ID == "" || !filepath.IsAbs(req.Path) {
			return nil, invalid
		}
		if agents.Locate(ctx, req.ID, req.Path) != nil {
			return nil, denied
		}
		return true, nil
	case "pull.preview", "pull.create":
		return s.pull(ctx, m, b)
	case "pull.read", "pull.merge", "pull.draft":
		return s.openedPull(ctx, m, b)
	case "preferences.get", "preferences.save":
		var p struct {
			ID    string
			Value json.RawMessage
		}
		if ipc.Decode(b, &p) != nil || len(b) > 128<<10 {
			return nil, invalid
		}
		valid, known := preferences[p.ID]
		if !known {
			return nil, invalid
		}
		var value json.RawMessage
		n, e := s.DB.Get(p.ID, &value)
		if e != nil {
			return nil, e
		}
		if m == "preferences.get" {
			return value, nil
		}
		if !valid(p.Value) {
			return nil, invalid
		}
		return true, s.DB.Put(p.ID, n, p.Value)
	case "memory.list", "memory.read", "memory.put", "memory.drop", "memory.restore", "memory.keep", "memory.agents":
		return s.memories(m, b)
	case "private.services.console":
		var p map[string]*string
		if ipc.Decode(b, &p) != nil || len(p) != 1 || p["pairing"] == nil {
			return nil, invalid
		}
		return grai.Console(ctx, s.Root, *p["pairing"])
	case "agent.list", "private.agent.startup":
		return s.listAgents(ctx, b, m == "private.agent.startup")
	case "services.status", "services.refresh", "private.services.start", "migration.inspect":
		if ipc.Decode(b, &struct{}{}) != nil {
			return nil, invalid
		}
		switch m {
		case "private.services.start":
			s.hub.start(s.Ctx, &s.jobs, func(ctx context.Context) grai.Status {
				return grai.Connect(ctx, s.Root, s.hub.report)
			})
			s.watchLeft()
			s.jobs.Go(s.refreshAgents)
			s.driving.Do(func() {
				s.jobs.Go(func() { s.drive(s.Ctx, s.inspectAccount, agents.Run) })
				s.jobs.Go(func() { s.pilots(s.Ctx, s.inspectAccount, agents.Run) })
			})
			return true, nil
		case "migration.inspect":
			return migration.WithResults(s.DB, migration.Inspect(ctx, s.Legacy))
		default:
			return s.hub.read(ctx, m == "services.refresh")
		}
	case "run.start", "run.send", "run.stop", "run.answer", "run.merge", "run.next", "check.start", "check.fix":
		return s.control(ctx, m, b)
	case "check.stop":
		return s.stopTest(b)
	case "run.assist":
		return s.letAssist(b)
	case "assist.get":
		return s.getAssistance(b)
	case "assist.save":
		return s.saveAssistance(b)
	case "assist.take":
		return s.takeOrder(b)
	case "assist.release":
		return s.actOnRelease(ctx, b)
	case "assist.idea":
		return s.actOnIdea(b)
	case "assist.file":
		return s.fileFor(ctx, b, agents.Run)
	case "run.configure":
		return s.configure(ctx, b, s.inspectAccount)
	case "run.checkouts.set":
		return s.setCheckouts(ctx, b)
	case "run.delete.preview":
		return s.previewDelete(ctx, b)
	case "run.delete":
		return s.deleteRun(ctx, b)
	case "run.subagent.stop":
		return s.stopSubagent(b)
	case "private.run.request":
		return s.requestHandle(b)
	case "review.commit", "review.diff":
		return s.review(ctx, m, b)
	case "runs.survey":
		return s.survey(ctx, b)
	case "context.pick":
		return s.pick(b)
	case "context.picture":
		return s.showPicture(b)
	case "run.picture":
		return s.runPicture(b)
	case "private.context.paste":
		return s.paste(b)
	case "issue.attach":
		return s.fillTicket(ctx, b, trackers.Attach)
	case "issue.picture":
		return s.showTicketPicture(ctx, b)
	case "private.issue.download":
		return s.saveTicketFile(ctx, b)
	case "issue.stages", "issue.stages.map", "issue.stages.set":
		return s.issueStages(ctx, m, b, agents.Run)
	case "issue.draft":
		return s.draftIssue(ctx, b, agents.Run)
	case "issue.draft.prepare":
		return s.prepareDraft(b, agents.Run)
	case "issue.draft.cancel":
		if ipc.Decode(b, &struct{}{}) != nil {
			return nil, invalid
		}
		s.drafts.cancel("")
		return true, nil
	case "issue.workProject.set", "chat.link":
		var p struct {
			ID, Ticket, Project string
			Revision            int64
		}
		if ipc.Decode(b, &p) != nil {
			return nil, invalid
		}
		if _, e := s.issue(ctx, p.Ticket); e != nil {
			return nil, e
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		st, n, e := s.read()
		if e != nil {
			return nil, e
		}
		if m == "chat.link" {
			r := st.find(p.ID)
			if r == nil || !r.heard(p.Revision) || r.Ticket != "" || r.Linked != "" {
				return nil, stale
			}
			r.Linked = p.Ticket
			r.Revision++
		} else {
			if p.Project != "" && st.project(p.Project) == nil {
				return nil, denied
			}
			st.Assignments[p.Ticket] = p.Project
		}
		return true, s.DB.Put("state", n, st)
	}
	if strings.HasPrefix(m, "integration.") || strings.HasPrefix(m, "issue.") || strings.HasPrefix(m, "comment.") {
		view, err := s.binding(ctx, m, b)
		s.hear(m, b, view, err)
		return view, err
	}
	switch m {
	case "repository.branches":
		return s.folderBranches(ctx, b)
	case "repository.pick":
		return s.addFolder(ctx, b)
	}
	var app, erased string
	var target agents.App
	if m == "agent.connect" || m == "agent.disconnect" {
		var p struct {
			ID           string
			Account      *string
			Local, Extra bool
		}
		if ipc.Decode(b, &p) != nil || !agents.Supported(p.ID) || (m == "agent.connect") != (p.Account != nil) ||
			p.Local && (p.Extra || p.Account == nil || *p.Account == "" || !agents.SupportsCLIAccount(p.ID)) || p.Extra && p.Account == nil {
			return nil, invalid
		}
		app = p.ID
		if m == "agent.connect" {
			profile := s.agentProfile()
			if p.Local {
				profile = agents.CLIProfile(profile)
			} else if p.Extra {
				profile = agents.ExtraProfile(profile)
			}
			var err error
			target, err = connectAgent(ctx, app, *p.Account, profile, agents.SignIn, agents.InspectApp)
			if err != nil {
				return nil, err
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, e := s.read()
	if e != nil {
		return nil, e
	}
	var result any = true
	switch m {
	case "workspace.snapshot":
		var req struct{ IncludeModels bool }
		if ipc.Decode(b, &req) != nil {
			return nil, invalid
		}
		accounts, ids := s.accountViews(st)
		s.estimateDefaults(st)
		snap := st.snapshot(s.Legacy, ids)
		snap["accounts"] = accounts
		snap["capabilities"] = map[string]bool{"browserAuth": runtime.GOOS == "darwin"}
		result, err := migration.WithResults(s.DB, migration.Detect(s.Legacy))
		if err != nil {
			return nil, err
		}
		snap["migration"] = result
		snap["indexed"] = s.indexStatus(st)
		snap["savedEfforts"] = s.savedEfforts(st)
		snap["memories"] = s.known(st)
		// The window reads Assist again when this has changed.
		snap["assist"] = s.pilot.version
		var bindings []trackers.Binding
		// The workspace opens without a name as well.
		if _, err := s.DB.Get("bindings", &bindings); err == nil {
			if person := trackers.Owner(bindings); person != nil {
				snap["identity"] = person
			}
		}
		// Only a window that has just opened asks for this.
		if req.IncludeModels {
			s.addKnownTickets(snap, st)
			s.addModelPreviews(snap, st)
		}
		return snap, nil
	case "workspace.welcome":
		if ipc.Decode(b, &struct{}{}) != nil {
			return nil, invalid
		}
		st.Started = true
	case "agent.effort":
		return s.saveEffort(st, b)
	case "agent.connect", "agent.disconnect":
		// A cancelled browser attempt must never replace the current binding.
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		st.Connected[app] = m == "agent.connect"
		binding := target.Binding
		old := st.Bindings[app]
		if binding == "" {
			delete(st.Bindings, app)
		} else {
			st.Bindings[app] = binding
			target.Connected = true
			result = target
			s.noteAccount(st, target)
		}
		if !st.Connected[app] || old != binding {
			s.drafts.cancel(app)
			if s.mapping != nil && s.mapping.app == app {
				s.mapping.stop()
			}
			s.sites.forget(app)
			s.computer.forget(app)
			for _, r := range st.Runs {
				if r.Agent == app && s.turns[r.ID] != nil {
					s.turns[r.ID].cancel()
				}
			}
		}
	case "run.items":
		var p struct{ ID string }
		if ipc.Decode(b, &p) != nil {
			return nil, invalid
		}
		r := st.find(p.ID)
		if r == nil {
			return nil, denied
		}
		view := map[string]any{"run": r.shown(), "noted": s.noted(r), "messages": s.recorded(st, r), "questions": r.open(time.Now()), "plan": r.Plan, "next": r.offers()}
		if len(r.Requests) > 0 {
			view["request"], view["decisions"] = r.request(), r.decisions()
		}
		if len(r.Tests) > 0 {
			view["tests"] = r.testViews()
		}
		if len(r.Subagents) > 0 {
			view["subagents"], view["stoppable"] = r.Subagents, s.halt(r.ID) != nil
			// They never crowd out the conversation.
			if data, err := json.Marshal(view); err != nil || len(data) > ipc.MaxReplyBytes-256 {
				delete(view, "subagents")
			}
		}
		return view, nil
	case "draft.save":
		var p struct {
			ID    string
			Draft draft
		}
		if ipc.Decode(b, &p) != nil || p.ID == "" || len(p.ID) > 180 || utf8.RuneCountInString(p.Draft.Text) > 10000 || len(b) > 64000 {
			return nil, invalid
		}
		ticket, task := strings.CutPrefix(p.ID, taskDraft)
		if task {
			if p.Draft.Ticket != ticket {
				return nil, invalid
			}
			if e := s.admitTaskDraft(st, ticket, p.Draft); e != nil {
				return nil, e
			}
		} else if p.ID != "launch" && st.find(p.ID) == nil {
			return nil, denied
		}
		if p.Draft.Revision != st.Drafts[p.ID].Revision {
			return nil, stale
		}
		if task && strings.TrimSpace(p.Draft.Text) == "" {
			delete(st.Drafts, p.ID)
			result = int64(0)
			break
		}
		p.Draft.Revision++
		st.Drafts[p.ID] = p.Draft
		result = p.Draft.Revision
	case "project.save", "memory.save":
		var p Project
		if ipc.Decode(b, &p) != nil {
			return nil, invalid
		}
		p.Name = strings.TrimSpace(p.Name)
		if p.Name == "" || utf8.RuneCountInString(p.Name) > 80 || len(p.Folders) < 1 || len(p.Folders) > maxFolders || len(p.Memory) > 16000 || len(p.Keyword) > 200 || len(p.Assignee) > 200 || len(p.Status) > 200 || len(p.Sources) > 100 {
			return nil, invalid
		}
		for i, f := range p.Folders {
			if st.Roots[f].Path == "" || slices.Contains(p.Folders[:i], f) {
				return nil, denied
			}
		}
		for _, v := range st.Projects {
			if v.ID != p.ID && strings.EqualFold(v.Name, p.Name) {
				return nil, store.Conflict
			}
		}
		old := st.project(p.ID)
		for id, branch := range p.DefaultBranches {
			f, ok := st.granted(id)
			if !ok || !slices.Contains(p.Folders, id) {
				return nil, denied
			}
			// Keep an existing preference if its repository has become unavailable.
			if !validDefaultBranch(branch) || f.Plain && (old == nil || old.DefaultBranches[id] != branch) {
				return nil, invalid
			}
		}
		if p.ID == "" && p.Revision == 0 {
			p.ID = rand.Text()
			p.Revision = 1
			st.Projects = append(st.Projects, p)
		} else {
			if old == nil || old.Revision != p.Revision {
				return nil, stale
			}
			p.Revision++
			*old = p
		}
		result = p
	case "project.delete":
		// Its runs have the folders and the permissions that they started with, so they go on.
		var p struct {
			ID       string
			Revision int64
		}
		if ipc.Decode(b, &p) != nil {
			return nil, invalid
		}
		if old := st.project(p.ID); old == nil || old.Revision != p.Revision {
			return nil, stale
		}
		st.Projects = slices.DeleteFunc(st.Projects, func(v Project) bool { return v.ID == p.ID })
		maps.DeleteFunc(st.Assignments, func(_, project string) bool { return project == p.ID })
		for id, d := range st.Drafts {
			if d.Project == p.ID {
				d.Project = undecided
				st.Drafts[id] = d
			}
		}
		erased = projectBook(p.ID)
		s.wakeAssist()
	default:
		return nil, invalid
	}
	if err := s.DB.Put("state", n, st); err != nil {
		return nil, err
	}
	if erased != "" {
		s.burn(erased)
	}
	if app != "" {
		if cached := s.models.catalogs[app]; cached.Binding != target.Binding {
			s.forgetModels(app)
		}
		if target.Connected {
			s.rememberModels(target)
			s.jobs.Go(func() { agents.Keep(s.Ctx, app) })
		}
	}
	return result, nil
}

// A preference is a local branch name. The branch and its tip are checked
// against the repository at run time, since either can change after a save.
func validDefaultBranch(name string) bool {
	if name == "" || len(name) > 1024 || name == "HEAD" || strings.HasPrefix(name, "-") ||
		strings.HasSuffix(name, ".") || strings.Contains(name, "..") || strings.Contains(name, "@{") ||
		strings.ContainsAny(name, "~^:?*[\\") || strings.IndexFunc(name, func(r rune) bool { return r <= ' ' || r == 127 }) >= 0 {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".lock") {
			return false
		}
	}
	return true
}

// admitTaskDraft limits the unsent instructions kept for tickets. Each
// workspace snapshot carries every draft and has to fit in one frame. The
// identifier selects a configured account and scope, it grants no access.
func (s *Service) admitTaskDraft(st *state, ticket string, next draft) error {
	var bindings []trackers.Binding
	if _, err := s.DB.Get("bindings", &bindings); err != nil {
		return err
	}
	if !trackers.Listed(bindings, ticket) {
		return denied
	}
	size := func(d draft) int { data, _ := json.Marshal(d); return len(data) }
	count, total := 1, size(next)
	for id, d := range st.Drafts {
		other, task := strings.CutPrefix(id, taskDraft)
		if !task || other == ticket {
			continue
		}
		if !trackers.Listed(bindings, other) {
			delete(st.Drafts, id)
			continue
		}
		count++
		total += size(d)
	}
	if count > 100 || total > 200_000 {
		return errors.New("LIMIT")
	}
	return nil
}
