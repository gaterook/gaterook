// Package workspace orchestrates the desktop use cases. Provider credentials,
// native folder paths and agent resume handles have no renderer representation.
package workspace

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/appversion"
	"github.com/gaterook/gaterook/backend/internal/git"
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
	hub          serviceMonitor
	indexMu      sync.Mutex
	indexing     map[string]*indexJob
	publishing   map[string]bool
	trackersMu   sync.Mutex
	pending      publication
	DB           *store.Store
	Root, Legacy string
	Ctx          context.Context
	mu           sync.Mutex
	turns        map[string]*turn
	files        map[string]attachment
	jobs         sync.WaitGroup
}
type Project struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Folders  []string `json:"folders"`
	Sources  []string `json:"sources"`
	Keyword  string   `json:"keyword"`
	Memory   string   `json:"memory"`
	Revision int64    `json:"revision"`
}
type folder struct{ Path, Name, Identity string }
type draft struct {
	Text     string `json:"text"`
	Project  string `json:"project"`
	Ticket   string `json:"ticket"`
	Agent    string `json:"agent"`
	Model    string `json:"model"`
	Effort   string `json:"effort"`
	Mode     string `json:"mode"`
	Revision int64  `json:"revision"`
}
type state struct {
	Started     bool
	Projects    []Project
	Roots       map[string]folder
	Connected   map[string]bool
	Bindings    map[string]string
	Drafts      map[string]draft
	Assignments map[string]string
	Runs        []run
}

func (s *Service) read() (*state, int64, error) {
	st := &state{Projects: []Project{}, Roots: map[string]folder{}, Connected: map[string]bool{}, Bindings: map[string]string{}, Drafts: map[string]draft{}, Assignments: map[string]string{}, Runs: []run{}}
	n, e := s.DB.Get("state", st)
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
	st, n, e := s.read()
	if e != nil {
		return e
	}
	dirty := false
	for i := range st.Runs {
		r := &st.Runs[i]
		if r.Status == "Running" || r.Status == "Needs you" {
			r.Status = "Interrupted"
			r.Questions = nil
			r.Revision++
			dirty = true
		}
	}
	if dirty {
		return s.DB.Put("state", n, st)
	}
	return nil
}
func (s *Service) Wait() { s.jobs.Wait() }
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
func (st *state) snapshot(legacy string, turns map[string]*turn) map[string]any {
	folders := map[string]string{}
	for _, p := range st.Projects {
		for _, id := range p.Folders {
			folders[id] = st.Roots[id].Name
		}
	}
	// This flag exists only in the live snapshot. The request handle stays
	// on the authenticated desktop channel and never enters the run record.
	type liveSummary struct {
		summary
		AppAccessRequested bool `json:"appAccessRequested,omitempty"`
	}
	list := []liveSummary{}
	for _, r := range st.Runs {
		t := turns[r.ID]
		requested := t != nil && t.personal.waiting() && t.personal.matches(st, &r)
		list = append(list, liveSummary{r.summary, requested})
	}
	return map[string]any{"appVersion": appversion.Version, "started": st.Started, "projects": st.Projects, "folders": folders, "drafts": st.Drafts, "assignments": st.Assignments, "connected": st.Connected, "runs": list, "migration": migration.Detect(legacy)}
}
func (s *Service) binding(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	var list []trackers.Binding
	n, e := s.DB.Get("bindings", &list)
	if e != nil {
		return nil, e
	}
	switch method {
	case "integration.result", "issue.list", "issue.fields", "issue.create", "issue.get", "issue.edit", "issue.transition", "comment.create", "comment.edit":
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
func (s *Service) issue(ctx context.Context, id string) (trackers.Issue, error) {
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	var list []trackers.Binding
	n, e := s.DB.Get("bindings", &list)
	if e != nil {
		return trackers.Issue{}, e
	}
	if n, e = s.refreshTracker(ctx, list, n, id); e != nil {
		return trackers.Issue{}, e
	}
	issue, e := trackers.Read(ctx, list, id)
	if e != nil {
		return issue, e
	}
	if rev, e := s.DB.Get("bindings", &list); e != nil || rev != n {
		return trackers.Issue{}, stale
	}
	return issue, nil
}

// Model discovery runs outside the workspace lock. Recheck the binding
// before returning a slow result so a disconnect cannot restore old choices.
func (s *Service) agentModels(ctx context.Context, id string, discover func(context.Context, string, string, ...string) agents.App) (agents.App, error) {
	st, _, err := s.read()
	if err != nil {
		return agents.App{}, err
	}
	binding := st.Bindings[id]
	if !st.Connected[id] || binding == "" {
		return agents.App{}, denied
	}
	app := discover(ctx, id, binding, filepath.Join(s.Root, "profiles", "codex"))
	st, _, err = s.read()
	if err != nil {
		return agents.App{}, err
	}
	if !st.Connected[id] || st.Bindings[id] != binding || app.ID != id || app.CanSignIn || app.Binding != "" && app.Binding != binding {
		return agents.App{}, stale
	}
	if !app.Ready || app.Binding == "" || len(app.Models) == 0 {
		return agents.App{}, errors.New("UNAVAILABLE")
	}
	return app, nil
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
		if ipc.Decode(b, &req) != nil || req.ID == "" {
			return nil, invalid
		}
		return s.agentModels(ctx, req.ID, agents.DiscoverApp)
	case "private.agent.inspect":
		var req struct{ ID string }
		if ipc.Decode(b, &req) != nil || !slices.Contains([]string{"codex", "claude-desktop", "cursor", "copilot", "antigravity"}, req.ID) {
			return nil, invalid
		}
		return agents.InspectApp(ctx, req.ID, filepath.Join(s.Root, "profiles", "codex")), nil
	case "migration.transfer", "agent.install", "agent.open", "agent.cancel":
		return nil, denied
	case "private.agent.install":
		var req struct{ ID string }
		if ipc.Decode(b, &req) != nil || req.ID != "copilot" {
			return nil, invalid
		}
		if agents.Install(ctx, req.ID, filepath.Join(s.Root, "profiles", "codex")) != nil {
			return nil, denied
		}
		return true, nil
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
		f, ok := indexFolder(st, input.ID)
		if !ok {
			return nil, denied
		}
		return f.Path, nil
	case "repository.index", "repository.search":
		return s.index(ctx, m, b)
	case "private.access.inspect", "private.access.arm", "private.access.decline", "private.access.poll", "private.access.finish", "private.access.stop":
		return s.personal(m, b)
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
	case "preferences.get", "preferences.save":
		var p struct {
			ID    string
			Value json.RawMessage
		}
		if ipc.Decode(b, &p) != nil || p.ID != "filters" || len(b) > 128<<10 {
			return nil, invalid
		}
		var value json.RawMessage
		n, e := s.DB.Get("filters", &value)
		if e != nil {
			return nil, e
		}
		if m == "preferences.get" {
			return value, nil
		}
		if len(p.Value) == 0 || p.Value[0] != '[' {
			return nil, invalid
		}
		return true, s.DB.Put("filters", n, p.Value)
	case "private.services.console":
		var p map[string]*string
		if ipc.Decode(b, &p) != nil || len(p) != 1 || p["pairing"] == nil {
			return nil, invalid
		}
		return grai.Console(ctx, s.Root, *p["pairing"])
	case "services.status", "services.refresh", "private.services.start", "migration.inspect", "agent.list":
		if ipc.Decode(b, &struct{}{}) != nil {
			return nil, invalid
		}
		switch m {
		case "private.services.start":
			s.hub.start(s.Ctx, &s.jobs, func(ctx context.Context) grai.Status {
				return grai.Probe(ctx, s.Root)
			})
			return true, nil
		case "migration.inspect":
			return migration.WithResults(s.DB, migration.Inspect(ctx, s.Legacy))
		case "agent.list":
			before, _, err := s.read()
			if err != nil {
				return nil, err
			}
			apps := agents.Discover(ctx, before.Bindings, filepath.Join(s.Root, "profiles", "codex"))
			st, _, err := s.read()
			if err != nil {
				return nil, err
			}
			for i, app := range apps {
				if st.Connected[app.ID] && app.Ready && st.Bindings[app.ID] != app.Binding {
					apps[i].Reconnect = true
					apps[i].Reason = "Account changed. Reconnect to confirm this account."
				}
			}
			return apps, nil
		default:
			return s.hub.read(ctx, m == "services.refresh")
		}
	case "run.start", "run.send", "run.stop", "run.answer":
		return s.control(ctx, m, b)
	case "review.commit", "review.diff", "review.execute", "checklist.get", "checklist.save":
		return s.review(ctx, m, b)
	case "context.pick":
		return s.pick(b)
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
			if r == nil || r.Revision != p.Revision || r.Ticket != "" || r.Linked != "" {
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
		return s.binding(ctx, m, b)
	}
	if m == "repository.branches" {
		var p struct{ ID string }
		if ipc.Decode(b, &p) != nil {
			return nil, invalid
		}
		st, _, e := s.read()
		if e != nil {
			return nil, e
		}
		if st.Roots[p.ID].Path == "" {
			return nil, denied
		}
		repo, err := git.Inspect(ctx, st.Roots[p.ID].Path)
		if err != nil || repo.Identity() != st.Roots[p.ID].Identity {
			return nil, denied
		}
		return repo, nil
	}
	if m == "repository.pick" {
		var p struct{ Path string }
		if ipc.Decode(b, &p) != nil {
			return nil, invalid
		}
		repo, e := git.Inspect(ctx, p.Path)
		if e != nil {
			return nil, denied
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		st, n, e := s.read()
		if e != nil {
			return nil, e
		}
		id := rand.Text()
		for k, r := range st.Roots {
			if r.Path == repo.Root && r.Identity == repo.Identity() {
				id = k
			}
		}
		name := filepath.Base(repo.Root)
		st.Roots[id] = folder{Path: repo.Root, Name: name, Identity: repo.Identity()}
		return map[string]string{"id": id, "name": name}, s.DB.Put("state", n, st)
	}
	var app, binding string
	if m == "agent.connect" || m == "agent.disconnect" {
		var p struct{ ID, Account string }
		if ipc.Decode(b, &p) != nil || p.ID == "" {
			return nil, invalid
		}
		app = p.ID
		if m == "agent.connect" {
			profile := filepath.Join(s.Root, "profiles", "codex")
			target := agents.InspectApp(ctx, app, profile)
			if target.Ready && (p.Account == "" || target.Account != p.Account) || !target.Ready && p.Account != "" {
				return nil, stale
			}
			if target.ID == app && !target.Ready && target.CanSignIn {
				if err := agents.SignIn(ctx, app, profile); errors.Is(err, context.DeadlineExceeded) {
					return nil, errors.New("EXPIRED")
				} else if ctx.Err() != nil {
					return nil, ctx.Err()
				} else if err != nil {
					return nil, errors.New("AUTH_REQUIRED")
				}
				target = agents.InspectApp(ctx, app, profile)
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if target.ID != app || !target.Ready || target.Binding == "" {
				return nil, denied
			}
			binding = target.Binding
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
	case "workspace.snapshot", "workspace.welcome":
		if ipc.Decode(b, &struct{}{}) != nil {
			return nil, invalid
		}
		if m == "workspace.snapshot" {
			snap := st.snapshot(s.Legacy, s.turns)
			snap["capabilities"] = map[string]bool{"browserAuth": runtime.GOOS == "darwin"}
			result, err := migration.WithResults(s.DB, migration.Detect(s.Legacy))
			if err != nil {
				return nil, err
			}
			snap["migration"] = result
			snap["indexed"] = s.indexStatus(st)
			return snap, nil
		}
		st.Started = true
	case "agent.connect", "agent.disconnect":
		// A cancelled browser attempt must never replace the current binding.
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		st.Connected[app] = m == "agent.connect"
		old := st.Bindings[app]
		if binding == "" {
			delete(st.Bindings, app)
		} else {
			st.Bindings[app] = binding
		}
		if !st.Connected[app] || old != binding {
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
		return map[string]any{"run": r.summary, "messages": r.Messages, "questions": r.Questions}, nil
	case "draft.save":
		var p struct {
			ID    string
			Draft draft
		}
		if ipc.Decode(b, &p) != nil || p.ID == "" || len(p.ID) > 180 || utf8.RuneCountInString(p.Draft.Text) > 10000 || len(b) > 64000 {
			return nil, invalid
		}
		if p.ID != "launch" && st.find(p.ID) == nil {
			return nil, denied
		}
		if p.Draft.Revision != st.Drafts[p.ID].Revision {
			return nil, stale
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
		if p.Name == "" || utf8.RuneCountInString(p.Name) > 80 || len(p.Folders) < 1 || len(p.Folders) > 16 || len(p.Memory) > 16000 || len(p.Keyword) > 200 || len(p.Sources) > 100 {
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
	default:
		return nil, invalid
	}
	return result, s.DB.Put("state", n, st)
}

type attachment struct {
	Path   string
	Info   os.FileInfo
	Expiry time.Time
}

func (s *Service) pick(raw json.RawMessage) (any, error) {
	var p struct{ Paths []string }
	if ipc.Decode(raw, &p) != nil || len(p.Paths) > 10 {
		return nil, invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, f := range s.files {
		if time.Now().After(f.Expiry) {
			delete(s.files, id)
		}
	}
	if len(s.files) > 100 {
		return nil, busy
	}
	list := []any{}
	for _, path := range p.Paths {
		info, e := os.Lstat(path)
		if e != nil || !info.Mode().IsRegular() || info.Size() > 64000 {
			return nil, invalid
		}
		id := rand.Text()
		for key, f := range s.files {
			if os.SameFile(f.Info, info) {
				id = key
			}
		}
		s.files[id] = attachment{path, info, time.Now().Add(30 * time.Minute)}
		list = append(list, map[string]any{"id": id, "name": info.Name(), "size": info.Size()})
	}
	return list, nil
}
