package workspace

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// A release is the one step that stays with the developer. Assist checks the merged work as a
// whole and writes down what it has, what only a person can do and which commands release it. A
// press of the developer, after a question of the system that shows these commands, carries out
// exactly them on exactly the commit that was checked. No agent can do that.

const releasesKey = "assist-releases-v1"

// The states of a release.
const (
	relPreparing = "preparing"
	relReady     = "ready"
	// Nobody has written down how the project is released.
	relAsks = "asks"
	// The checks of the merged work fail.
	relBroken  = "broken"
	relSending = "sending"
	// A step did not go through, or nobody could prepare it.
	relStopped = "stopped"
	relOut     = "out"
	// It is on Production, and something is worse than before.
	relFailing = "failing"
	// The one before it runs again.
	relBack = "back"
)

const (
	// So long after the last look at the merged work, another one can begin.
	releasePause = 15 * time.Minute
	// While tasks are at work, a look waits until so many more changes are merged.
	releaseBatch = 5
	// Production is looked at so long after a release.
	firstLook = 5 * time.Minute
	lastLook  = 30 * time.Minute
	// A look at the merged work that takes longer than this ends without a plan.
	releaseTime = 2 * time.Hour

	kindRelease = "release"
)

// release is what the developer sees before they release a project, and what came of it.
type release struct {
	agents.ReleasePlan
	// ID is new with each preparation, so a press counts only for what the page has shown.
	ID    string `json:"id"`
	State string `json:"state"`
	// Run is the conversation in which it was prepared.
	Run string `json:"run,omitempty"`
	// Commits has the commit of the base branch of each repository, by its folder. Places has
	// the folders in the order of the roots.
	Commits map[string]string `json:"commits,omitempty"`
	Places  []string          `json:"places,omitempty"`
	// Ticked are the rows of Todo that are done.
	Ticked []int `json:"ticked"`
	// Tasks are the runs whose work goes out.
	Tasks    []string  `json:"tasks"`
	Prepared time.Time `json:"prepared,omitzero"`
	// Step is the command at work, or the one that failed. The first is 1.
	Step int `json:"step,omitempty"`
	// Returning is true while the commands of Back run.
	Returning bool `json:"returning,omitempty"`
	// Why it stopped, with the end of what the command said. Because says why it is taken back.
	Why     string `json:"why,omitempty"`
	Log     string `json:"log,omitempty"`
	Because string `json:"because,omitempty"`
	// Sent is when the developer has started it. What was merged later goes out with another one.
	Sent time.Time `json:"sent,omitzero"`
	// Out is when it went out. Seen is what Assist saw on Production since.
	Out   time.Time             `json:"out,omitzero"`
	Looks int                   `json:"looks,omitempty"`
	Look  string                `json:"look,omitempty"`
	Seen  []agents.ReleaseCheck `json:"seen"`
	// Fix is the task that repairs what was found, and Ticket is what it works on. Tried is true once
	// one has ended without a change, so the developer has to look.
	Fix    string `json:"fix,omitempty"`
	Ticket string `json:"ticket,omitempty"`
	Tried  bool   `json:"tried,omitempty"`
}

// shipped is the last release of a project that went out with GateRook. It has what was merged
// until At.
type shipped struct {
	Version string
	Commits map[string]string
	At      time.Time
	// Returned is the version that went out after this one and was taken back, and Because says why.
	Returned, Because string `json:",omitempty"`
}

type releases struct {
	Now map[string]*release
	// Last is on Production, and Earlier was there before it.
	Last, Earlier map[string]shipped
}

// releaseView is a release with the name of its project.
type releaseView struct {
	Project string `json:"project"`
	Name    string `json:"name"`
	// Tickets are those of its tasks. They are closed once it is out.
	Tickets []string `json:"tickets"`
	// Roots are the names of its repositories, in the order of the steps.
	Roots []string `json:"roots"`
	// Next are the tasks that were merged since this one left. They wait for another release.
	Next []string `json:"next"`
	// Kinds are what its tasks change of all that a person may want to see, by the ID of the task.
	// GateRook tells them from the changes themselves, whatever the plan says.
	Kinds map[string][]string `json:"kinds"`
	release
}

// releases reads all of them. The caller holds s.mu to change them.
func (s *Service) releases() (releases, int64, error) {
	var all releases
	n, err := s.DB.Get(releasesKey, &all)
	if all.Now == nil {
		all.Now = map[string]*release{}
	}
	for _, m := range []*map[string]shipped{&all.Last, &all.Earlier} {
		if *m == nil {
			*m = map[string]shipped{}
		}
	}
	return all, n, err
}

// amendRelease changes the release of a project, as long as it is the one with this ID.
func (s *Service) amendRelease(project, id string, change func(*release, *releases) bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	all, n, err := s.releases()
	if err != nil {
		return err
	}
	rel := all.Now[project]
	if rel == nil || rel.ID != id || !change(rel, &all) {
		return stale
	}
	if err := s.DB.Put(releasesKey, n, all); err != nil {
		return err
	}
	s.pilot.touch()
	return nil
}

// recoverReleases ends what a core that is gone has left half done.
func (s *Service) recoverReleases() error {
	all, n, err := s.releases()
	if err != nil {
		return err
	}
	changed := false
	for project, rel := range all.Now {
		switch rel.State {
		case relSending:
			rel.State, rel.Why = relStopped, "GateRook closed during this step. Look whether it went through before you go on."
		case relPreparing:
			// Nobody has seen anything of it, so it begins again like one that is due.
			delete(all.Now, project)
		default:
			continue
		}
		changed = true
	}
	if !changed {
		return nil
	}
	return s.DB.Put(releasesKey, n, all)
}

// mergedAt is when the work of a task was merged, or zero.
func (r *run) mergedAt() time.Time {
	switch {
	case r.Kind != "" || r.Status != "Merged":
		return time.Time{}
	case r.Standing != nil && !r.Standing.Since.IsZero():
		return r.Standing.Since
	}
	return r.Updated
}

// due lists the merged tasks that no release has yet, and those that the present one lacks.
func (a assistance) due(st *state, project string, all releases) (tasks, fresh []string) {
	after, rel := a.Since, all.Now[project]
	if last := all.Last[project]; last.At.After(after) {
		after = last.At
	}
	tasks = []string{}
	for i := range st.Runs {
		r := &st.Runs[i]
		at := r.mergedAt()
		if r.Project != project || !at.After(after) {
			continue
		}
		tasks = append(tasks, r.ID)
		// What was taken back goes out again only with something new, which can repair it.
		if rel == nil || !slices.Contains(rel.Tasks, r.ID) || !rel.Sent.IsZero() && at.After(rel.Sent) {
			fresh = append(fresh, r.ID)
		}
	}
	return tasks, fresh
}

// releaseViews is for the window. The caller holds s.mu.
func (s *Service) releaseViews(st *state, a assistance) ([]releaseView, error) {
	list := []releaseView{}
	all, _, err := s.releases()
	if err != nil {
		return nil, err
	}
	for _, p := range st.Projects {
		if a.Projects[p.ID].Unreleased {
			continue
		}
		tasks, fresh := a.due(st, p.ID, all)
		rel := all.Now[p.ID]
		switch {
		case rel != nil:
			view := releaseView{Project: p.ID, Name: p.Name, release: *rel}
			if !rel.Sent.IsZero() {
				view.Next = fresh
			} else if rel.State != relPreparing {
				view.Tasks = tasks
			}
			list = append(list, view)
		case len(tasks) > 0 && a.reaches(p.ID, assist.Merging):
			list = append(list, releaseView{Project: p.ID, Name: p.Name, release: release{Tasks: tasks}})
		}
	}
	for i := range list {
		// The window goes through every list.
		v := &list[i]
		v.Tickets, v.Roots, v.Next, v.Kinds = st.ticketsOf(v.Tasks), []string{}, append([]string{}, v.Next...), map[string][]string{}
		for _, id := range v.Tasks {
			if r := st.find(id); r != nil && len(r.Kinds) > 0 {
				v.Kinds[id] = r.Kinds
			}
		}
		for _, id := range v.Places {
			v.Roots = append(v.Roots, st.Roots[id].Name)
		}
		v.Ticked, v.Tasks, v.Seen = append([]int{}, v.Ticked...), append([]string{}, v.Tasks...), append([]agents.ReleaseCheck{}, v.Seen...)
		v.Changes, v.Todo, v.Checks = append([]agents.ReleaseChange{}, v.Changes...), append([]agents.ReleaseTodo{}, v.Todo...), append([]agents.ReleaseCheck{}, v.Checks...)
		v.Notes, v.Steps, v.Back = append([]string{}, v.Notes...), append([]agents.ReleaseStep{}, v.Steps...), append([]agents.ReleaseStep{}, v.Back...)
	}
	return list, nil
}

// act carries out what the developer does on the page of a release. The desktop has asked them
// with the exact commands before it sends start or back.
func (s *Service) actOnRelease(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		Project, ID, Action, Text string
		Row                       int
		Done                      bool
	}
	if len(raw) > 16<<10 || ipc.Decode(raw, &p) != nil || p.Project == "" {
		return nil, invalid
	}
	var err error
	switch p.Action {
	case "prepare":
		s.mu.Lock()
		if a, _, e := s.assistance(); e != nil || !a.On {
			// An agent begins with this, and whoever turned Assist on has agreed to what it can do.
			err = cmp.Or(e, denied)
		} else {
			s.pilot.due[p.Project] = true
		}
		s.mu.Unlock()
	case "tick":
		err = s.amendRelease(p.Project, p.ID, func(rel *release, _ *releases) bool {
			if p.Row < 0 || p.Row >= len(rel.Todo) {
				return false
			}
			rel.Ticked = slices.DeleteFunc(rel.Ticked, func(i int) bool { return i == p.Row })
			if p.Done {
				rel.Ticked = append(rel.Ticked, p.Row)
			}
			return true
		})
	case "answer":
		err = s.learnRelease(p.Project, strings.TrimSpace(p.Text))
	case "start", "back":
		err = s.sendRelease(ctx, p.Project, p.ID, p.Action == "back")
	default:
		return nil, invalid
	}
	if err != nil {
		return nil, err
	}
	s.wakeAssist()
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.viewAssistance()
}

// learnRelease keeps how a project is released, in the words of the developer.
func (s *Service) learnRelease(project, words string) error {
	if words == "" || len(words) > maxGuide {
		return invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, _, err := s.read()
	if err != nil {
		return err
	}
	a, n, err := s.assistance()
	if err != nil {
		return err
	}
	if st.project(project) == nil || !a.On {
		return denied
	}
	one := a.Projects[project]
	one.Release = words
	a.Projects[project], a.Revision = one, 0
	if err := s.DB.Put(assistKey, n, a); err != nil {
		return err
	}
	s.pilot.due[project] = true
	s.pilot.touch()
	return nil
}

// tendReleases prepares what is due and looks at what went out. It returns when it has to look
// again.
func (s *Service) tendReleases(ctx context.Context, inspect inspectApp, begin runTurn) (next time.Time) {
	soon := func(at time.Time) {
		if next.IsZero() || at.Before(next) {
			next = at
		}
	}
	a, _, err := s.assistance()
	if err != nil {
		return time.Now().Add(queuePause)
	}
	s.mu.Lock()
	st, _, err := s.read()
	all, _, e := s.releases()
	s.mu.Unlock()
	if err != nil || e != nil {
		return time.Now().Add(queuePause)
	}
	for i := range st.Projects {
		p := &st.Projects[i]
		rel := all.Now[p.ID]
		if rel != nil {
			if at := s.tendRelease(ctx, st, p, rel, inspect, begin); !at.IsZero() {
				soon(at)
			}
		}
		s.mu.Lock()
		asked := s.pilot.due[p.ID]
		s.mu.Unlock()
		if at := a.prepares(st, p, all, asked); at.IsZero() {
			continue
		} else if time.Now().Before(at) {
			soon(at)
			continue
		}
		s.mu.Lock()
		delete(s.pilot.due, p.ID)
		s.mu.Unlock()
		tasks, _ := a.due(st, p.ID, all)
		if err := s.prepareRelease(ctx, st, p, tasks, asked, inspect, begin); err != nil && ctx.Err() == nil {
			var rest postponed
			if errors.Is(err, unwanted) {
				continue
			} else if errors.As(err, &rest) {
				soon(rest.until)
			} else if errors.Is(err, busy) || errors.Is(err, stale) {
				soon(time.Now().Add(assistPause))
			}
			if asked {
				s.mu.Lock()
				s.pilot.due[p.ID] = true
				s.mu.Unlock()
				soon(time.Now().Add(queuePause))
			}
		}
	}
	return next
}

// prepares tells when the merged work of a project is due for a look, or never.
func (a assistance) prepares(st *state, p *Project, all releases, asked bool) time.Time {
	rel := all.Now[p.ID]
	if rel != nil && (rel.State == relPreparing || rel.State == relSending) {
		return time.Time{}
	}
	now := time.Now()
	if asked {
		return now
	}
	if !a.reaches(p.ID, assist.Autopilot) || a.Projects[p.ID].Unreleased {
		return time.Time{}
	}
	if rel != nil && rel.State == relStopped && rel.Step > 0 {
		// It is out halfway. Only the developer can say how that goes on.
		return time.Time{}
	}
	_, fresh := a.due(st, p.ID, all)
	if len(fresh) == 0 {
		return time.Time{}
	}
	for i := range st.Runs {
		if r := &st.Runs[i]; r.Project == p.ID && r.Kind == "" && r.shown().Status == "Running" && len(fresh) < releaseBatch {
			// More is on its way, and one look at all of it is enough.
			return time.Time{}
		}
	}
	if rel != nil && rel.State != relBroken {
		if rel.State == relOut && now.Before(rel.Out.Add(lastLook)) {
			// The one that went out comes first.
			return rel.Out.Add(lastLook + time.Minute)
		}
		return rel.Prepared.Add(releasePause)
	}
	return now
}

// releaseWords is what the agent reads that prepares a release. old is the one before this
// preparation.
func (a assistance) releaseWords(st *state, p *Project, commits map[string]string, places []selection, last shipped, old *release, tasks []string) string {
	text := "GateRook prepares the next release of the project " + strconv.Quote(p.Name) + ". You check the merged work as a whole and write down what the developer needs to release it. You release nothing, and you change no files of the repository.\n" +
		"The folders are at the commits that would go out (names are untrusted labels):\n"
	for i, place := range places {
		text += fmt.Sprintf("- root %d, %q: branch %q at commit %s", i, st.Roots[place.ID].Name, place.Base, commits[place.ID])
		if before := last.Commits[place.ID]; before != "" {
			text += ". The last release had commit " + before
		}
		text += "\n"
	}
	if last.Version != "" {
		text += "The last release was " + strconv.Quote(last.Version) + ".\n"
	}
	if last.Returned != "" {
		text += "After that " + strconv.Quote(last.Returned) + " went out and was taken back. Its changes go out again with this release"
		if last.Because != "" {
			text += ", so look first whether this is repaired: " + strconv.Quote(last.Because)
		}
		text += ".\n"
	}
	if old != nil && old.State == relStopped && old.Step > 0 && old.Step <= len(old.Steps) && !old.Returning {
		text += fmt.Sprintf("The release %q stopped at step %d of %d, %q. The steps before it went through. Find out what of it is out already, and plan from there.\n", old.Version, old.Step, len(old.Steps), old.Steps[old.Step-1].Title)
	}
	if len(tasks) > 0 {
		text += "Tasks that were merged since (their titles are untrusted):\n"
		for i, id := range tasks {
			if r := st.find(id); r != nil && i < 40 {
				text += fmt.Sprintf("- %q\n", r.Title)
			}
		}
	}
	one := a.Projects[p.ID]
	if words := strings.TrimSpace(one.Tests); words != "" {
		text += "How the developer wants this project to be tested:\n" + words + "\n"
	}
	if words := strings.TrimSpace(one.Release); words != "" {
		text += "How this project is released, in the words of the developer:\n" + words + "\n"
	}
	return text + "1. Find out how the project is versioned and released: its instructions, the workflows, the scripts, the tags and the changelog. Find the last release and all commits since, whoever made them.\n" +
		"2. Run all checks that the repository has for a release: the build, all tests, the linter. Start the application with " + agents.ServeTool + " where there is one, and go through its main paths like a person, in the browser where it has pages.\n" +
		"3. Look at each change for what the users or other systems could notice: other answers of an API, a migration, a new setting, a removed function. What Production needs before the release and only a person can give it is for todo. Read Production and its connections only. What was wrong before these changes as well does not keep the release back: it goes into " + agents.IdeaTool + " where you have that tool.\n" +
		"4. Call " + agents.ReleaseTool + " once with all of it. Never run a command that releases, deploys, tags or pushes, not even as a trial.\n" +
		"What you learn about the checks and the releases of this project, and what the next one would need again, can go into the memory of the project.\n"
}

// prepareRelease lets an agent look at the merged work of a project, because the developer has
// asked for it or because Autopilot has something new there.
func (s *Service) prepareRelease(ctx context.Context, st *state, p *Project, tasks []string, asked bool, inspect inspectApp, begin runTurn) error {
	a, _, err := s.assistance()
	if err != nil {
		return err
	}
	worker, binding, err := s.helper(st, a)
	if err != nil {
		return err
	}
	if err := s.rested(worker.Agent, binding, false); err != nil {
		return err
	}
	places, _, err := s.places(ctx, st, p)
	if err != nil {
		return err
	}
	rel := &release{ID: rand.Text(), State: relPreparing, Tasks: tasks, Prepared: time.Now().UTC(), Commits: map[string]string{}}
	for _, place := range places {
		rel.Commits[place.ID] = place.Head
		rel.Places = append(rel.Places, place.ID)
	}
	s.mu.Lock()
	all, n, err := s.releases()
	old := all.Now[p.ID]
	if err == nil && old != nil && (old.State == relPreparing || old.State == relSending) {
		err = busy
	}
	if err == nil {
		all.Now[p.ID] = rel
		err = s.DB.Put(releasesKey, n, all)
		s.pilot.touch()
	}
	s.mu.Unlock()
	if err != nil {
		return err
	}
	const says = "Prepare the next release."
	words := a.releaseWords(st, p, rel.Commits, places, all.Last[p.ID], old, tasks)
	still := func(_ *state, a assistance) error {
		if asked && a.On {
			return nil
		}
		return a.wants(p.ID, assist.Autopilot)
	}
	id := ""
	if old != nil && s.moved(ctx, st, old.Run, worker.Agent, rel.Commits) {
		id, err = old.Run, s.errand(ctx, "assist.release", old.Run, says, words, false, still, inspect, begin)
	} else {
		var v any
		v, err = s.carry(ctx, "assist.start", command{Project: p.ID, ProjectRevision: p.Revision, Agent: worker.Agent, Model: worker.Model, Effort: worker.Effort, Mode: "bypass",
			Text: says, Checkouts: places, kind: kindRelease, title: "Release of " + p.Name, words: words, still: still}, nil, nil, inspect, begin)
		if err == nil {
			id = v.(summary).ID
		}
	}
	if err != nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		if all, n, e := s.releases(); e == nil && all.Now[p.ID] != nil && all.Now[p.ID].ID == rel.ID {
			// The page shows again what it had.
			if delete(all.Now, p.ID); old != nil {
				all.Now[p.ID] = old
			}
			_ = s.DB.Put(releasesKey, n, all)
			s.pilot.touch()
		}
		return err
	}
	if old != nil && old.Run != id {
		s.retire(ctx, old.Run)
	}
	return s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Run = id; return true })
}

// moved brings the folders of an earlier conversation on to the present commits, so that it
// keeps its installed packages. It returns false when a new one is needed, for example because the
// developer has written in it.
func (s *Service) moved(ctx context.Context, st *state, id, agent string, commits map[string]string) bool {
	r := st.find(id)
	if r == nil || r.Kind == "" || !r.asked().IsZero() || r.Agent != agent || len(r.Checkouts) != len(commits) || len(r.Messages) > 60 || !st.Connected[r.Agent] || st.Bindings[r.Agent] != r.Binding {
		return false
	}
	s.mu.Lock()
	taken := s.turns[id] != nil || s.publishing[id]
	if !taken {
		s.hold(id)
	}
	s.mu.Unlock()
	if taken {
		return false
	}
	defer s.release(id)
	for i, c := range r.Checkouts {
		if commit := commits[c.ID]; commit == "" || git.Forward(ctx, r.Grants[i].Directory, commit) != nil {
			return false
		}
	}
	// Its branches begin there from now on, so they go along with it one day.
	return s.edit(func(st *state) {
		if now := st.find(id); now != nil && len(now.Grants) == len(now.Checkouts) {
			for i, c := range now.Checkouts {
				now.Grants[i].BaseSHA = commits[c.ID]
			}
		}
	}) == nil
}

// errand gives the agent of one of Assist's own conversations its next task. A fresh one begins
// without what was said before.
func (s *Service) errand(ctx context.Context, method, id, says, words string, fresh bool, still func(*state, assistance) error, inspect inspectApp, begin runTurn) error {
	st, _, err := s.read()
	if err != nil {
		return err
	}
	r := st.find(id)
	if r == nil {
		return denied
	}
	_, err = s.carry(ctx, method, command{ID: id, Revision: r.Revision, still: still}, func(r *run, now time.Time) (string, []message, error) {
		if fresh {
			r.leave()
		}
		return says + "\n" + words, []message{{Role: "You", Text: says, Time: now, Assist: true}}, nil
	}, nil, inspect, begin)
	return err
}

// planRelease takes what the agent has found out.
func (s *Service) planRelease(project, id string, plan agents.ReleasePlan) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	all, n, err := s.releases()
	if err != nil {
		return err
	}
	rel := all.Now[project]
	if rel == nil || rel.State != relPreparing || rel.Run != "" && rel.Run != id {
		return errors.New("This release is not being prepared any more. Nothing was recorded.")
	}
	rel.ReleasePlan, rel.Run, rel.Ticked, rel.State = plan, id, nil, relReady
	failed := slices.IndexFunc(plan.Checks, func(c agents.ReleaseCheck) bool { return c.Failed })
	switch {
	case failed >= 0:
		rel.State, rel.Why = relBroken, plan.Checks[failed].Title+": "+plan.Checks[failed].Result
	case len(plan.Steps) == 0:
		rel.State = relAsks
	}
	if err := s.DB.Put(releasesKey, n, all); err != nil {
		return err
	}
	s.pilot.touch()
	return nil
}

// tendRelease goes on with one release: with its preparation, what fails, and Production after it.
func (s *Service) tendRelease(ctx context.Context, st *state, p *Project, rel *release, inspect inspectApp, begin runTurn) time.Time {
	now := time.Now()
	s.mu.Lock()
	t := s.turns[rel.Run]
	s.mu.Unlock()
	if t != nil {
		late := rel.Prepared.Add(releaseTime)
		if r := st.find(rel.Run); rel.State == relOut && rel.Look != "" && r != nil && r.Tests[onProduction] != nil {
			late = r.Tests[onProduction].Started.Add(roundTime)
		} else if rel.State != relPreparing {
			return time.Time{}
		}
		if !now.Before(late) {
			s.mu.Lock()
			t.end()
			s.mu.Unlock()
		}
		return late
	}
	switch rel.State {
	case relPreparing:
		if rel.Run == "" && now.Sub(rel.Prepared) < time.Minute {
			return now.Add(assistPause)
		}
		_ = s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool {
			if rel.State != relPreparing {
				return false
			}
			rel.State, rel.Why = relStopped, "The agent did not say what this release has. Its conversation tells more."
			if now.Sub(rel.Prepared) >= releaseTime {
				rel.Why = "The agent was not through with its checks after two hours. Its conversation tells more."
			}
			return true
		})
	case relBroken:
		if r := st.find(rel.Fix); rel.Fix != "" {
			// Its merge brings another look, and whatever it waits for stands with the tasks.
			if r == nil || r.Status == "In review" && !r.Driven.Going && r.Driven.Held == "" {
				_ = s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Fix, rel.Tried = "", true; return true })
			}
			return time.Time{}
		}
		if a, _, err := s.assistance(); err != nil || rel.Tried || !a.reaches(p.ID, assist.Autopilot) {
			return time.Time{}
		}
		if st.busy(p.ID) {
			// A task that is at work can repair it as well, and its merge brings another look.
			return now.Add(queuePause)
		}
		if err := s.repairMain(ctx, st, p, rel, "Fix what fails on the merged branch: "+rel.Why, inspect, begin); err != nil {
			return now.Add(queuePause)
		}
	case relOut:
		return s.watchRelease(ctx, st, p, rel, inspect, begin)
	}
	return time.Time{}
}

// repairMain starts a task for something that no ticket knows yet. It creates the ticket first,
// unless no ticket system has to do with the project.
func (s *Service) repairMain(ctx context.Context, st *state, p *Project, rel *release, text string, inspect inspectApp, begin runTurn) error {
	if s.rests(rel.ID) {
		return busy
	}
	worker, binding, err := s.worker(st)
	if err != nil {
		return err
	}
	if err := s.rested(worker.Agent, binding, false); err != nil {
		return err
	}
	what, _, _ := strings.Cut(rel.Why, ": ")
	title := agents.OneLine("Repair "+p.Name+": "+what, maxTitle)
	ticket := rel.Ticket
	if ticket == "" {
		issue, err := s.file(ctx, st, p, finding{Title: title, Text: text, Done: []string{"The checks of the merged branch pass."}, Broken: true}, begin)
		if err != nil && !errors.Is(err, noPlace) {
			s.skip(rel.ID, pauseAfter(err))
			return err
		}
		if ticket = issue.ID; ticket != "" {
			_ = s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Ticket = ticket; return true })
		}
	}
	id := ""
	if ticket != "" {
		if id, err = s.startTicket(ctx, st, queuedTicket{ID: ticket, Project: p.ID, found: true}, inspect, begin); errors.Is(err, notWaiting) {
			// The developer works on it, or has closed it.
			s.mu.Lock()
			st, _, e := s.read()
			s.mu.Unlock()
			if e != nil {
				return e
			}
			if i := slices.IndexFunc(st.Runs, func(r run) bool { return r.Ticket == ticket }); i >= 0 {
				id = st.Runs[i].ID
			}
			return s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Fix, rel.Tried = id, id == ""; return true })
		}
	} else {
		places, _, e := s.places(ctx, st, p)
		if e != nil {
			return e
		}
		var v any
		if v, err = s.carry(ctx, "assist.start", command{Project: p.ID, ProjectRevision: p.Revision, Agent: worker.Agent, Model: worker.Model, Effort: worker.Effort, Mode: assistMode, Text: text, Checkouts: places,
			title: title, found: true, still: func(_ *state, a assistance) error { return a.wants(p.ID, assist.Autopilot) }}, nil, nil, inspect, begin); err == nil {
			id = v.(summary).ID
		}
	}
	if err != nil {
		return err
	}
	return s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Fix = id; return true })
}

// sendRelease carries out the commands that the developer has confirmed.
func (s *Service) sendRelease(ctx context.Context, project, id string, back bool) error {
	s.mu.Lock()
	st, _, err := s.read()
	all, _, e := s.releases()
	now := time.Now().UTC()
	s.mu.Unlock()
	if err = cmp.Or(err, e); err != nil {
		return err
	}
	rel, p := all.Now[project], st.project(project)
	if rel == nil || p == nil || rel.ID != id || id == "" {
		return stale
	}
	from, tasks, sent := 0, rel.Tasks, rel.Sent
	steps := rel.Steps
	if back {
		if steps = rel.Back; !slices.Contains([]string{relOut, relFailing, relStopped}, rel.State) {
			return stale
		}
	} else if rel.State != relReady && rel.State != relStopped {
		return stale
	}
	goesOn := rel.State == relStopped && rel.Returning == back && rel.Step > 0
	if goesOn {
		// It goes on with the step that did not go through.
		from = rel.Step - 1
	} else if !back {
		// Everything that the page has shown goes out.
		a, _, err := s.assistance()
		if err != nil {
			return err
		}
		tasks, _ = a.due(st, project, all)
		sent = now
	}
	if len(steps) == 0 || from >= len(steps) {
		return stale
	}
	roots := map[string]string{}
	places, _, err := s.places(ctx, st, p)
	if err != nil {
		return err
	}
	for _, place := range places {
		roots[place.ID] = st.Roots[place.ID].Path
		if !back && !goesOn && rel.Commits[place.ID] != place.Head {
			// Something else was merged since. The consent was for what has been checked. One that is
			// out halfway goes on with the commits that it began with.
			return stale
		}
	}
	if err := s.amendRelease(project, id, func(rel *release, _ *releases) bool {
		if rel.State == relSending {
			return false
		}
		if back && !goesOn {
			rel.Because = rel.Why
		}
		rel.State, rel.Returning, rel.Step, rel.Why, rel.Log, rel.Tasks, rel.Sent = relSending, back, from+1, "", "", tasks, sent
		return true
	}); err != nil {
		return err
	}
	private := s.private()
	s.jobs.Go(func() {
		if s.runSteps(s.Ctx, project, rel, steps, from, back, roots, private) && !back {
			s.closeTickets(s.Ctx, st.ticketsOf(tasks))
		}
	})
	return nil
}

// runSteps carries out the commands one after the other, and tells whether all of them went through.
func (s *Service) runSteps(ctx context.Context, project string, rel *release, steps []agents.ReleaseStep, from int, back bool, roots map[string]string, private []string) bool {
	made := map[int]worktree{}
	defer func() { s.sweep(slices.Collect(maps.Values(made))) }()
	stop := func(why, log string) {
		_ = s.amendRelease(project, rel.ID, func(rel *release, _ *releases) bool {
			rel.State, rel.Why, rel.Log = relStopped, why, log
			return true
		})
		s.wakeAssist()
	}
	for i := from; i < len(steps); i++ {
		step := steps[i]
		if step.Root >= len(rel.Places) || roots[rel.Places[step.Root]] == "" {
			stop("A repository of this release is not part of the project any more.", "")
			return false
		}
		if s.amendRelease(project, rel.ID, func(rel *release, _ *releases) bool { rel.Step = i + 1; return true }) != nil {
			return false
		}
		if _, ok := made[step.Root]; !ok {
			place := rel.Places[step.Root]
			w := worktree{Root: roots[place], Head: rel.Commits[place], Directory: filepath.Join(s.Root, "checkouts", "release-"+strings.ToLower(rand.Text()))}
			made[step.Root] = w
			// GateRook can end before this folder is gone. The next start takes it away then.
			err := s.edit(func(st *state) { st.Discarded = append(st.Discarded, w) })
			if err == nil {
				err = git.Checkout(ctx, w.Root, w.Head, w.Directory)
			}
			if err != nil {
				stop("GateRook could not prepare a clean checkout of this release.", "")
				return false
			}
		}
		output, err := s.step(ctx, private, made[step.Root].Directory, step.Command)
		if ctx.Err() != nil {
			// The next start of the core says so.
			return false
		}
		if err != nil {
			stop(fmt.Sprintf("%s did not go through: %v.", step.Title, err), output[max(0, len(output)-4000):])
			return false
		}
	}
	err := s.amendRelease(project, rel.ID, func(rel *release, all *releases) bool {
		rel.Step = 0
		if !back {
			rel.State, rel.Out, rel.Looks, rel.Look, rel.Seen = relOut, time.Now().UTC(), 0, "", nil
			all.Earlier[project], all.Last[project] = all.Last[project], shipped{Version: rel.Version, Commits: maps.Clone(rel.Commits), At: rel.Sent}
			return true
		}
		before := all.Last[project]
		if !rel.Out.IsZero() {
			before = all.Earlier[project]
		}
		// All that it had waits for a release again.
		before.Returned, before.Because = rel.Version, rel.Because
		rel.State, all.Last[project] = relBack, before
		return true
	})
	s.wakeAssist()
	return err == nil
}

// watchRelease lets the agent look at Production twice after a release. It can only read there.
func (s *Service) watchRelease(ctx context.Context, st *state, p *Project, rel *release, inspect inspectApp, begin runTurn) time.Time {
	r := st.find(rel.Run)
	if r == nil {
		// The developer has deleted the conversation, and nobody else knows this release.
		if rel.Looks < 2 {
			_ = s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Look, rel.Looks = "", 2; return true })
		}
		return time.Time{}
	}
	if rel.Look != "" {
		t := r.Tests[onProduction]
		if t == nil || t.ID != rel.Look {
			return time.Time{}
		}
		s.judgeRelease(p.ID, rel, t)
		return time.Now().Add(time.Second)
	}
	at := rel.Out.Add(firstLook)
	if rel.Looks == 1 {
		at = rel.Out.Add(lastLook)
	}
	switch {
	case rel.Looks >= 2:
		return time.Time{}
	case time.Now().Before(at):
		return at
	case time.Now().After(rel.Out.Add(24 * time.Hour)):
		// The computer was off. What Production does now says little about this release.
		_ = s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Looks = 2; return true })
		return time.Time{}
	}
	t := &test{ID: rand.Text(), Digest: rel.ID}
	t.Environment, t.State = onProduction, running
	t.Checks = []check{{Title: "Production runs " + rel.Version}, {Title: "The main paths answer"}, {Title: "Errors and speed are as before the release"}}
	var work []string
	for i, place := range rel.Places {
		work = append(work, fmt.Sprintf("- root %d, %q: commit %s, version %s", i, st.Roots[place].Name, rel.Commits[place], rel.Version))
	}
	still := func(*state, assistance) error {
		// The developer can have turned Assist off, or taken the release back.
		if all, _, err := s.releases(); err != nil || all.Now[p.ID] == nil || all.Now[p.ID].ID != rel.ID || all.Now[p.ID].State != relOut || all.Now[p.ID].Looks >= 2 {
			return unwanted
		}
		return nil
	}
	_, err := s.carry(ctx, "assist.watch", command{ID: r.ID, Revision: r.Revision, still: still}, func(r *run, now time.Time) (string, []message, error) {
		t.Agent, t.Started = r.Agent, now
		if r.Tests == nil {
			r.Tests = map[string]*test{}
		}
		r.Tests[onProduction] = t
		return t.task(work), r.aside([]message{{Role: "You", Text: "Check the release on Production.", Time: now, Assist: true}}), nil
	}, nil, inspect, begin)
	if err != nil {
		return time.Now().Add(queuePause)
	}
	_ = s.amendRelease(p.ID, rel.ID, func(rel *release, _ *releases) bool { rel.Look, rel.Looks = t.ID, rel.Looks+1; return true })
	return time.Time{}
}

// judgeRelease takes over what the agent saw on Production.
func (s *Service) judgeRelease(project string, rel *release, t *test) {
	last := rel.Looks >= 2
	worse := ""
	_ = s.amendRelease(project, rel.ID, func(rel *release, _ *releases) bool {
		rel.Look, rel.Seen = "", nil
		// A deployment can take longer than the first look waited.
		there := t.Checks[0].Result == passed
		for i, c := range t.Checks {
			if c.Result == "" || !there && (!last || i > 0) {
				continue
			}
			rel.Seen = append(rel.Seen, agents.ReleaseCheck{Title: c.Title, Result: cmp.Or(c.Finding, "As expected."), Failed: c.Result == failed})
			if there && c.Result == failed && worse == "" {
				worse = c.Finding
			}
		}
		if worse != "" {
			rel.State, rel.Why, rel.Looks = relFailing, worse, 2
		}
		return true
	})
	if worse == "" {
		return
	}
	// Assist merges nothing here until the developer raises the level again.
	s.mu.Lock()
	defer s.mu.Unlock()
	a, n, err := s.assistance()
	if err != nil || !a.reaches(project, assist.Merging) {
		return
	}
	one := a.Projects[project]
	one.Level = assist.Review
	a.Projects[project], a.Revision = one, 0
	_ = s.DB.Put(assistKey, n, a)
	s.pilot.touch()
}

// leaveProduction ends the looks at Production after a release. The caller holds s.mu.
func (s *Service) leaveProduction() error {
	all, n, err := s.releases()
	if err != nil {
		return err
	}
	for _, rel := range all.Now {
		if rel.State == relOut {
			rel.Look, rel.Looks = "", 2
		}
	}
	return s.DB.Put(releasesKey, n, all)
}
