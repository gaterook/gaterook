package workspace

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// Assist works on what it has found like on everything else: through a ticket. So the ticket
// system of the project shows what is being done, and why. A connected AI app writes the ticket,
// and says where it belongs if there is more than one place. Only a project that has nothing to do
// with a connected ticket system gets a chat instead.

// finding is what a ticket is made from.
type finding struct {
	// Title, Text and Done are the ticket if no app can write it.
	Title, Text string
	Done        []string
	Broken      bool
	// Added are the words of the developer about it.
	Added string
	// Agent is the app that writes the ticket. Without one, the app of the next task does.
	Agent   string
	Picture *agents.Picture
}

// place is where a ticket can go: a project in Jira or a repository on GitHub.
type place struct {
	Account, Host, Provider, Scope, Name string
	// Tasks is how many tasks of the project have come from there.
	Tasks int
}

const (
	// mostPlaces is how many of them an app can choose from.
	mostPlaces = 40
	// ideaPicture is the name of the picture of an idea in a ticket and in a message.
	ideaPicture = "Screenshot.jpg"
)

// noPlace means that no connected ticket system has to do with the project, or that the developer
// has to say which one does.
var noPlace = errors.New("NO_PLACE")

// placesFor lists where a ticket of a project can go, the likeliest first: the task sources that
// the developer has chosen for it, or else where its earlier tickets are, or else the repositories
// that its folders come from. sure is false when nothing leads from the project to these places.
func (s *Service) placesFor(ctx context.Context, st *state, p *Project) (list []place, sure bool, err error) {
	var bindings []trackers.Binding
	if _, err := s.DB.Get("bindings", &bindings); err != nil {
		return nil, false, err
	}
	tasks := map[string]int{}
	for i := range st.Runs {
		if r := &st.Runs[i]; r.Project == p.ID && r.Ticket != "" {
			if parts := strings.Split(r.Ticket, "."); len(parts) == 4 {
				tasks[parts[0]+"."+parts[1]]++
			}
		}
	}
	for _, b := range bindings {
		for _, scope := range b.Scopes {
			if !b.Pending {
				list = append(list, place{b.ID, b.Host, b.Provider, scope, b.ScopeNames[scope], tasks[b.ID+"."+b.Containers[scope]]})
			}
		}
	}
	slices.SortStableFunc(list, func(a, b place) int { return cmp.Compare(b.Tasks, a.Tasks) })
	// Two accounts can lead to the same place. The one that was used more has come first.
	seen := map[string]bool{}
	list = slices.DeleteFunc(list, func(one place) bool {
		key := strings.ToLower(one.Provider + " " + one.Host + " " + one.Scope)
		double := seen[key]
		seen[key] = true
		return double
	})
	var origins []string
	for _, id := range p.Folders {
		if f, ok := st.granted(id); ok {
			if scope, err := git.GitHubScope(ctx, f.Path); err == nil {
				origins = append(origins, scope)
			}
		}
	}
	for _, fits := range []func(place) bool{
		func(one place) bool { return slices.Contains(p.Sources, one.Provider+":"+one.Scope) },
		func(one place) bool { return one.Tasks > 0 },
		func(one place) bool {
			return one.Provider == "github" && slices.ContainsFunc(origins, func(scope string) bool { return strings.EqualFold(scope, one.Scope) })
		},
	} {
		if near := slices.DeleteFunc(slices.Clone(list), func(one place) bool { return !fits(one) }); len(near) > 0 {
			return near[:min(len(near), mostPlaces)], true, nil
		}
	}
	return list[:min(len(list), mostPlaces)], false, nil
}

// line tells an app about a place.
func (one place) line(number int) string {
	text := fmt.Sprintf("%d. ", number)
	if one.Provider == "jira" {
		text += fmt.Sprintf("the Jira project %s", one.Scope)
	} else {
		text += "the GitHub repository " + one.Scope
	}
	if one.Name != "" && one.Name != one.Scope {
		text += fmt.Sprintf(", %q", one.Name)
	}
	if one.Tasks > 0 {
		text += fmt.Sprintf(", with %d earlier tasks of this software", one.Tasks)
	}
	return text
}

// compose has an app write the ticket. Without one, the finding is the ticket as it stands.
func (s *Service) compose(ctx context.Context, st *state, p *Project, f finding, places []place, sure bool, begin draftRun) (ticketDraft, error) {
	added := strings.TrimSpace(f.Added)
	plain := ticketDraft{Title: f.Title, Type: "Task", Description: strings.TrimSpace(f.Text + "\n\n" + added), Criteria: f.Done}
	if f.Broken {
		plain.Type = "Bug"
	}
	agent := f.Agent
	if agent == "" {
		worker, _, err := s.worker(st)
		if err != nil {
			return plain, nil
		}
		agent = worker.Agent
	}
	asked, done := s.drafts.beside(ctx, agent)
	defer done()
	s.mu.Lock()
	to, err := s.drafter(agent)
	s.mu.Unlock()
	if err != nil {
		return plain, nil
	}
	req := draftRequest{Agent: agent, Alone: true, Text: f.Title + "\n\n" + f.Text + "\n\nAcceptance criteria\n- " + strings.Join(f.Done, "\n- ")}
	if added != "" {
		req.Text += "\n\nThe developer adds:\n" + added
	}
	if len(places) > 1 || !sure {
		for _, id := range p.Folders {
			req.Software = append(req.Software, st.Roots[id].Name)
		}
		for i, one := range places {
			req.Places = append(req.Places, one.line(i+1))
		}
	}
	to.Prompt = req.prompt("")
	d, err := s.written(asked, to, draftReply{}, true, begin)
	switch {
	case ctx.Err() != nil:
		return d, ctx.Err()
	case err != nil:
		return plain, nil
	}
	return d, nil
}

// text is the description of a ticket with its criteria, as each ticket system shows them best.
// The form of a new ticket writes the same.
func (d ticketDraft) text(provider string) string {
	if len(d.Criteria) == 0 {
		return d.Description
	}
	gap, heading := "\n", "Acceptance criteria\n"
	if provider == "github" {
		gap, heading = "\n\n", "## Acceptance criteria\n\n"
	}
	return strings.TrimSpace(d.Description + gap + heading + "- " + strings.Join(d.Criteria, "\n- "))
}

// tracker asks a ticket system for something, as the window does.
func (s *Service) tracker(ctx context.Context, method string, input any) (any, error) {
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	if s.desk.call != nil {
		return s.desk.call(ctx, method, raw)
	}
	if method == "issue.attach" {
		return s.fillTicket(ctx, raw, trackers.Attach)
	}
	view, err := s.binding(ctx, method, raw)
	s.hear(method, raw, view, err)
	return view, err
}

// file creates the ticket for a finding. It belongs to the account of the developer, like every
// ticket that they create here.
func (s *Service) file(ctx context.Context, st *state, p *Project, f finding, begin draftRun) (trackers.Issue, error) {
	none := trackers.Issue{}
	places, sure, err := s.placesFor(ctx, st, p)
	if err != nil {
		return none, err
	}
	if len(places) == 0 {
		return none, noPlace
	}
	d, err := s.compose(ctx, st, p, f, places, sure, begin)
	if err != nil {
		return none, err
	}
	at := d.Place - 1
	if at < 0 || at >= len(places) {
		if !sure {
			return none, noPlace
		}
		at = 0
	}
	to := places[at]
	view, err := s.tracker(ctx, "issue.fields", map[string]string{"id": to.Account, "scope": to.Scope})
	if err != nil {
		return none, err
	}
	fields, ok := view.(trackers.Fields)
	if !ok {
		return none, stale
	}
	named := func(list []trackers.Option, name string) string {
		for _, one := range list {
			if one.Name == name {
				return one.ID
			}
		}
		return ""
	}
	in := map[string]any{"id": to.Account, "scope": to.Scope, "title": d.Title, "description": d.text(to.Provider), "priority": named(fields.Priorities, "Medium")}
	if len(fields.Types) > 0 {
		in["type"] = cmp.Or(named(fields.Types, d.Type), named(fields.Types, "Task"), fields.Types[0].ID)
	}
	if slices.ContainsFunc(fields.Assignees, func(one trackers.Option) bool { return one.ID == fields.Me }) {
		in["assignees"] = []string{fields.Me}
	}
	a, _, err := s.assistance()
	if err != nil {
		return none, err
	}
	if label := trackers.AutopilotLabel; a.Source == trackers.QueueLabel && a.reaches(p.ID, assist.Autopilot) && (fields.NewLabels || named(fields.Labels, label) != "") {
		// If the work cannot begin at once, Autopilot finds the ticket like any other.
		in["labels"] = []string{label}
	}
	if view, err = s.tracker(ctx, "issue.create", in); err != nil {
		return none, err
	}
	issue, ok := view.(trackers.Issue)
	if !ok || issue.ID == "" {
		return none, stale
	}
	_ = s.edit(func(st *state) { st.Assignments[issue.ID] = p.ID })
	if f.Picture != nil && issue.Source == "jira" {
		s.mu.Lock()
		id := rand.Text()
		s.files[id] = attachment{Type: f.Picture.Type, Pasted: f.Picture.Data, Expiry: time.Now().Add(time.Minute)}
		s.mu.Unlock()
		// The agent gets it with the ticket then. Without it the ticket still says everything.
		sending, stop := context.WithTimeout(ctx, 20*time.Second)
		_, _ = s.tracker(sending, "issue.attach", map[string]any{"id": issue.ID, "files": []string{id}})
		stop()
	}
	return issue, nil
}

// fileFor creates the ticket for an idea that the developer has said yes to in the window.
func (s *Service) fileFor(ctx context.Context, raw json.RawMessage, begin draftRun) (any, error) {
	var p struct{ ID, Agent, Text string }
	if len(raw) > 64<<10 || ipc.Decode(raw, &p) != nil || p.ID == "" || p.Agent != "" && !agents.Supported(p.Agent) || len([]rune(p.Text)) > maxAdded {
		return nil, invalid
	}
	return s.fileIdea(ctx, p.ID, p.Agent, p.Text, begin)
}

// maxAdded is how much the developer can add to an idea. An app reads both in one request.
const maxAdded = 7000

// fileIdea creates the ticket for an idea once. Whoever asks again gets the same ticket.
func (s *Service) fileIdea(ctx context.Context, id, agent, added string, begin draftRun) (trackers.Issue, error) {
	none := trackers.Issue{}
	s.mu.Lock()
	st, _, err := s.read()
	b, _, e := s.ideas()
	at := slices.IndexFunc(b.Open, func(i idea) bool { return i.ID == id && !i.Raw })
	var one idea
	var p *Project
	if at >= 0 {
		one = b.Open[at]
		p = st.project(one.Project)
	}
	switch {
	case cmp.Or(err, e) != nil:
		err = cmp.Or(err, e)
	case p == nil:
		err = stale
	case s.pilot.filing[id]:
		err = busy
	case one.Ticket == "":
		s.pilot.filing[id] = true
	}
	s.mu.Unlock()
	if err != nil {
		return none, err
	}
	if one.Ticket != "" {
		return s.issue(ctx, one.Ticket)
	}
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.pilot.filing, id)
	}()
	f := finding{Title: one.Title, Text: one.words(), Done: one.Done, Broken: one.Kind == assist.Broken, Agent: agent, Added: added}
	if one.Picture {
		if shown, ok := s.keptPicture(one.ID); ok {
			f.Picture = &shown
		}
	}
	issue, err := s.file(ctx, st, p, f, begin)
	if err != nil {
		return none, err
	}
	// It stays among the ideas until the work begins, so that its picture reaches the agent.
	_ = s.jot(func(b *notebook) error {
		if i := slices.IndexFunc(b.Open, func(i idea) bool { return i.ID == id }); i >= 0 {
			b.Open[i].Ticket = issue.ID
		}
		return nil
	})
	return issue, nil
}

// skip lets something rest that could not begin, and rests tells whether it still does.
func (s *Service) skip(id string, pause time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pilot.skipped[id] = time.Now().Add(pause)
}

func (s *Service) rests(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return time.Now().Before(s.pilot.skipped[id])
}

// pauseAfter is how long nobody tries to file the same thing again. A ticket system that did not
// say whether it has the ticket gets no second one by itself.
func pauseAfter(err error) time.Duration {
	if err.Error() == "OUTCOME_UNKNOWN" {
		return 7 * 24 * time.Hour
	}
	return skipPause
}
