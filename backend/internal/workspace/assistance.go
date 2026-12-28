package workspace

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

const assistKey = "assist-v1"

// assistance is what the developer has decided about Assist. It has a record of its own, so the
// state of the workspace does not carry it along.
type assistance struct {
	Revision int64 `json:"revision"`
	// Ready is true once the developer has answered the questions of its first start.
	Ready bool         `json:"ready"`
	On    bool         `json:"on"`
	Level assist.Level `json:"level"`
	// Projects holds what differs for one of them, by its ID.
	Projects map[string]assistedProject `json:"projects"`
	// Source names the tickets that Autopilot takes, and Slots how many tasks at a time.
	Source string `json:"source"`
	Slots  int    `json:"slots"`
	// Own lets Autopilot take its own ideas once no ticket is left.
	Own bool `json:"own"`
	// Guards are the kinds of changes that the developer merges themselves.
	Guards []string `json:"guards"`
	// Worker is the app that does the tasks which Assist begins, or empty for the one that the
	// developer used last. Tester is the app that tests, or empty for another one than the work was
	// written with.
	Worker choice `json:"worker"`
	Tester choice `json:"tester"`
	// Keep is the part of a plan, in percent, that Assist leaves to the developer.
	Keep int `json:"keep"`
	// Kinds are the ideas that it looks for. Times says when it looks around by itself, and Hour
	// at which one once a day.
	Kinds []string `json:"kinds"`
	Times string   `json:"times"`
	Hour  int      `json:"hour"`
	// Hooks are the scripts of the developer that can ask for a look.
	Hooks []assistHook `json:"hooks"`
	// Since is when the developer turned it on first. What was merged before is no news. Raised is
	// when it began to build and test what they start, so an older choice of a mode does not count.
	// Rested is when they turned it off last, for the same reason.
	Since  time.Time `json:"since,omitzero"`
	Raised time.Time `json:"raised,omitzero"`
	Rested time.Time `json:"rested,omitzero"`
	// Led is true once the guard for the branch that users get is among the others.
	Led bool `json:"led,omitempty"`
}

type assistedProject struct {
	// Assist goes no further than this here.
	Level assist.Level `json:"level,omitempty"`
	// How the project is tested and released, in the words of the developer.
	Tests   string `json:"tests,omitempty"`
	Release string `json:"release,omitempty"`
	// Unreleased is true when GateRook has nothing to do with its releases.
	Unreleased bool `json:"unreleased,omitempty"`
}

// maxGuide is how long such words can be.
const maxGuide = 4000

func newAssistance() assistance {
	return assistance{Level: assist.Review, Projects: map[string]assistedProject{}, Source: trackers.QueueMine, Slots: 2, Guards: assist.Usual(assist.Review), Keep: 25, Kinds: assist.Kinds(), Times: assist.AfterWork, Hour: 9, Hooks: []assistHook{}}
}

// assistance reads what the developer has decided. Without a record nothing is on.
func (s *Service) assistance() (assistance, int64, error) {
	a := newAssistance()
	n, err := s.DB.Get(assistKey, &a)
	if err != nil {
		return newAssistance(), 0, err
	}
	if a.Projects == nil {
		a.Projects = map[string]assistedProject{}
	}
	if a.Hooks == nil {
		a.Hooks = []assistHook{}
	}
	if n > 0 && !a.Led {
		// An earlier build had no guard for the branch that users get, and Autopilot held back every
		// other kind of change unless the developer said otherwise.
		if a.Guards = append([]string{assist.Main}, a.Guards...); a.Level == assist.Autopilot && len(a.Guards) == len(assist.Known()) {
			a.Guards = assist.Usual(a.Level)
		}
		a.Led = true
	}
	a.Revision = n
	return a, n, nil
}

// levelOf is how far Assist goes in a project.
func (a assistance) levelOf(project string) assist.Level {
	return a.Level.Lower(a.Projects[project].Level)
}

// reaches tells whether Assist does something by itself in a project.
func (a assistance) reaches(project string, level assist.Level) bool {
	return a.On && a.levelOf(project).Reaches(level)
}

// valid tells whether an app can work with this choice. Without an app there is nothing to choose.
func (c choice) valid() bool {
	return (c.Agent == "" && c == choice{} || agents.Supported(c.Agent)) && len(c.Model) <= 128 && len(c.Effort) <= 24
}

func (a assistance) valid(st *state) bool {
	if !a.Level.Valid() || a.Slots < 1 || a.Slots > 3 || a.Keep < 0 || a.Keep > 90 || a.On && !a.Ready || !slices.Contains(assist.Times(), a.Times) || a.Hour < 0 || a.Hour > 23 ||
		!slices.Contains([]string{trackers.QueueMine, trackers.QueueSprint, trackers.QueueLabel}, a.Source) ||
		!a.Worker.valid() || !a.Tester.valid() {
		return false
	}
	known := func(list, of []string) bool {
		for i, id := range list {
			if !slices.Contains(of, id) || slices.Contains(list[:i], id) {
				return false
			}
		}
		return true
	}
	for id, p := range a.Projects {
		if st.project(id) == nil || p.Level != "" && !p.Level.Valid() || len(p.Tests) > maxGuide || len(p.Release) > maxGuide {
			return false
		}
	}
	return known(a.Guards, assist.Known()) && known(a.Kinds, assist.Kinds()) && validHooks(a.Hooks, st)
}

// saveAssistance takes over what the developer has decided. The desktop has asked them before
// anything that lets Assist do more by itself.
func (s *Service) saveAssistance(raw json.RawMessage) (any, error) {
	next := assistance{}
	if len(raw) > 128<<10 || ipc.Decode(raw, &next) != nil {
		return nil, invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, _, err := s.read()
	if err != nil {
		return nil, err
	}
	before, n, err := s.assistance()
	if err != nil {
		return nil, err
	}
	// A project can have been deleted since.
	maps.DeleteFunc(next.Projects, func(id string, p assistedProject) bool { return st.project(id) == nil || p == (assistedProject{}) })
	next.Hooks = slices.DeleteFunc(next.Hooks, func(h assistHook) bool { return st.project(h.Project) == nil })
	if !next.valid(st) {
		return nil, invalid
	}
	if next.Revision != before.Revision {
		return nil, stale
	}
	next.Revision, next.Led = 0, true
	if next.Since = before.Since; next.On && next.Since.IsZero() {
		next.Since = time.Now().UTC()
	}
	drives := func(a assistance) bool { return a.On && a.Level.Reaches(assist.Review) }
	if next.Raised = before.Raised; drives(next) && !drives(before) {
		next.Raised = time.Now().UTC()
	}
	if next.Rested = before.Rested; before.On && !next.On {
		next.Rested = time.Now().UTC()
	}
	if err := s.DB.Put(assistKey, n, next); err != nil {
		return nil, err
	}
	if err := s.louder(before, next); err != nil {
		return nil, err
	}
	if before.On && !next.On {
		err = s.restAssist()
	} else if !before.On && next.On || next.Keep < before.Keep || next.Worker != before.Worker || next.Tester != before.Tester {
		err = s.rouseAssist()
	}
	if err != nil {
		return nil, err
	}
	if before.Source != next.Source {
		s.pilot.queue = nil
	}
	s.pilot.read = time.Time{}
	s.pilot.touch()
	s.wakeAssist()
	return s.viewAssistance()
}

// turnedOff is why Assist does not go on with a task.
const turnedOff = "You turned Assist off."

// unwanted means that Assist may not begin this any more.
var unwanted = errors.New("UNWANTED")

// wants returns an error unless Assist still goes as far in a project.
func (a assistance) wants(project string, level assist.Level) error {
	if !a.reaches(project, level) {
		return unwanted
	}
	return nil
}

// restAssist ends everything that Assist has begun. A turn that the developer has asked for goes
// on, with nothing after it. All messages and changes stay. The caller holds s.mu.
func (s *Service) restAssist() error {
	st, n, err := s.read()
	if err != nil {
		return err
	}
	for i := range st.Runs {
		r := &st.Runs[i]
		t := s.turns[r.ID]
		switch {
		case r.Driven.Going:
			r.Driven = driven{Held: turnedOff}
		case t == nil:
			continue
		case r.Driven.Step != "" || r.Kind != "" || r.byAssist():
			t.end()
			continue
		case r.Mode != assistMode:
			continue
		default:
			r.Driven.Rests = true
		}
		r.Revision++
	}
	if err := s.DB.Put("state", n, st); err != nil {
		return err
	}
	clear(s.pilot.wanted)
	clear(s.pilot.heard)
	return s.leaveProduction()
}

// rouseAssist looks again at once at what waits for a plan, and goes on after the turns that are
// at work. The caller holds s.mu.
func (s *Service) rouseAssist() error {
	st, n, err := s.read()
	if err != nil {
		return err
	}
	for i := range st.Runs {
		if d := &st.Runs[i].Driven; d.Rests || d.Waits != "" {
			d.Rests, d.After, d.Waits = false, time.Time{}, ""
			st.Runs[i].Revision++
		}
	}
	return s.DB.Put("state", n, st)
}

// assistView is all that the window shows of Assist, apart from the runs.
type assistView struct {
	assistance
	// Held says why Autopilot takes nothing new.
	Held     string         `json:"held,omitempty"`
	Queue    []queuedTicket `json:"queue"`
	Releases []releaseView  `json:"releases"`
	// Moved are the tickets that have got another status from Assist.
	Moved []movedTicket `json:"moved"`
	// Door is the socket that the hooks write to, while it is open.
	Door string `json:"door,omitempty"`
	// Ideas are those that wait for the developer, and Quiet the kinds that they did not want.
	Ideas  []idea      `json:"ideas"`
	Quiet  []string    `json:"quiet"`
	Rounds []roundView `json:"rounds"`
}

// viewAssistance is for the window. The caller holds s.mu.
func (s *Service) viewAssistance() (any, error) {
	a, _, err := s.assistance()
	if err != nil {
		return nil, err
	}
	view := assistView{assistance: a, Door: s.pilot.door.path, Queue: []queuedTicket{}, Releases: []releaseView{}, Moved: append([]movedTicket{}, s.pilot.moved...), Ideas: []idea{}, Quiet: []string{}, Rounds: []roundView{}}
	st, _, err := s.read()
	if err != nil {
		return nil, err
	}
	if a.Ready {
		if view.Releases, err = s.releaseViews(st, a); err != nil {
			return nil, err
		}
	}
	b, _, err := s.ideas()
	if err != nil {
		return nil, err
	}
	view.Quiet = append(view.Quiet, b.Quiet...)
	if a.On {
		view.Ideas, view.Rounds = b.waiting(st, a), b.roundsAtWork(st)
	}
	if a.On && a.Level == assist.Autopilot {
		view.Held = s.pilot.held
		view.Queue = append(view.Queue, s.pilot.queue...)
	}
	return view, nil
}

// getAssistance answers the window.
func (s *Service) getAssistance(raw json.RawMessage) (any, error) {
	if ipc.Decode(raw, &struct{}{}) != nil {
		return nil, invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.viewAssistance()
}

// merges tells whether Assist may merge the work of a run. Once the developer has chosen a level,
// it decides, also about a single task while Assist is off. Before that, the mode of the task says
// so itself.
func (s *Service) merges(r *run) bool {
	a, _, err := s.assistance()
	return err == nil && (!a.Ready || a.levelOf(r.Project).Reaches(assist.Merging))
}

// guards names the kinds of changes that the developer keeps to themselves.
func (s *Service) guards() []string {
	a, _, err := s.assistance()
	if err != nil {
		return assist.Known()
	}
	return a.Guards
}

// collects tells whether the developer wants ideas about a project.
func (s *Service) collects(project string) bool {
	a, _, err := s.assistance()
	return err == nil && project != "" && a.reaches(project, assist.Ideas) && len(a.Kinds) > 0
}

// tester is the app that the developer has chosen for tests.
func (s *Service) tester() choice {
	a, _, _ := s.assistance()
	return a.Tester
}

// worker is who does a task that Assist begins: the app that the developer has chosen for that, or
// else the one that they used last.
func (s *Service) worker(st *state) (choice, string, error) {
	if a, _, err := s.assistance(); err == nil && a.Worker.Agent != "" {
		return a.Worker, st.Bindings[a.Worker.Agent], st.away(a.Worker, "new tasks")
	}
	c, binding := st.worker()
	if c.Agent == "" {
		return c, "", denied
	}
	return c, binding, nil
}

// kept is the part of a plan, in percent, that Assist leaves to the developer.
func (s *Service) kept() int {
	a, _, err := s.assistance()
	if err != nil || !a.On {
		return 0
	}
	return a.Keep
}

// guide is what the developer has written about the tests of a project, for the agent that tests.
func (s *Service) guide(project string) string {
	a, _, _ := s.assistance()
	words := strings.TrimSpace(a.Projects[project].Tests)
	if words == "" {
		return ""
	}
	return "How the developer wants this project to be tested:\n" + words + "\n"
}
