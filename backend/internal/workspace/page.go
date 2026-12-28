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
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// The agent of a run can test GateRook in a page of the GateRook in which it works. The window
// opens that page in the browser of the run and decides what the page may ask for. Here the
// developer is asked: before the agent sees the page, and before it changes a ticket there.

// ownPage is the site of that page.
const ownPage = "app://gw"

// pageChange is a change of a ticket that the developer decides about.
type pageChange struct {
	id      string
	cancel  context.CancelFunc
	done    chan struct{}
	allowed bool
}

var (
	pageMissing = errors.New("This GateRook offers no page of its own to agents now. Nothing was opened.")
	pageRefused = errors.New("The developer did not allow the page of GateRook. Go on without it, or ask them what to do. Do not ask for it again unless they bring it up.")
)

const (
	pageHint = "To test GateRook itself, open app://gw/ with workspace_browser. It is the page of the GateRook that you work in, with the accounts of the developer, who is asked first."
	// pageWords tell the agent what the page is, so that it takes nothing there for a fault of the work.
	pageWords = "This is the GateRook that you work in, with the accounts and the data of the developer. The title of the page ends with the commit that it was built from. " +
		"Look at everything, but change only test data of your own. GateRook asks the developer before a ticket is created or changed, and your next action waits for the answer. A ticket that you created here you can change without that. " +
		"Everything else that changes something belongs to the developer: messages and answers to agents, runs, merges, pull requests, deletions, files, accounts, programs and settings. The page refuses it, and that is no fault of the work. " +
		"It does not open links to other sites either. You get their address."
)

// offers tells whether the window has a page of GateRook for agents.
func (d *siteDesk) offers() bool {
	return d.page && (d.reader != nil || time.Since(d.seen) < 5*time.Second)
}

// withdraw takes back a question about a change that can no longer happen.
func (g *siteUse) withdraw() {
	if g.change != nil {
		g.change.cancel()
		g.change = nil
	}
}

// selfTest tells an agent how it can test GateRook. The caller holds s.mu.
func (s *Service) selfTest(copy string) string {
	page := s.sites.offers()
	switch {
	case page && copy != "":
		return fmt.Sprintf("%s Only if a check needs the window itself, a dialog of the system or a start of the app, ask for a second copy, which has data of its own: %q.", pageHint, copy)
	case page:
		return pageHint
	case copy != "":
		return fmt.Sprintf("To test GateRook itself, ask for a second copy of the one that you work in: %q.", copy)
	}
	return ""
}

// admitPage asks the developer before the agent sees the page for the first time in a run.
func (s *Service) admitPage(job, ctx context.Context, own *run, t *turn, asking chan struct{}, ask asker) error {
	// Subagents can ask side by side. Each question knows the answer to the one before.
	select {
	case asking <- struct{}{}:
		defer func() { <-asking }()
	case <-ctx.Done():
		return siteEnded
	case <-job.Done():
		return siteEnded
	}
	s.mu.Lock()
	g, refusal := s.siteTurn(job, ctx, own, t)
	allowed := g != nil && g.page
	switch {
	case refusal != nil:
	case ask == nil || !s.sites.offers():
		refusal = pageMissing
	case t.refused[ownPage]:
		refusal = pageRefused
	}
	s.mu.Unlock()
	if refusal != nil || allowed {
		return refusal
	}
	q := agents.Question{ID: "page", Title: "Use this GateRook in Browser?", Options: []string{denyApps, allowRun}, Apps: []agents.AppRequest{{Name: "GateRook", Level: agents.LevelFull, Page: true}}}
	answer, err := ask(ctx, []agents.Question{q}, "Asked to use this GateRook in Browser.")
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if g, err = s.siteTurn(job, ctx, own, t); err != nil {
		return err
	}
	if answer[q.ID] != allowRun {
		if t.refused == nil {
			t.refused = map[string]bool{}
		}
		t.refused[ownPage] = true
		return pageRefused
	}
	g.page = true
	s.sites.change()
	return nil
}

// awaitChange waits for the answer about a change that the agent has begun on the page.
func (s *Service) awaitChange(job, ctx context.Context, id string) error {
	s.mu.Lock()
	var done chan struct{}
	if g := s.sites.runs[id]; g != nil && g.change != nil {
		done = g.change.done
	}
	s.mu.Unlock()
	if done == nil {
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
	case <-job.Done():
	}
	return siteEnded
}

// pageCall is how the window asks the developer about a change that an agent begins on the page,
// and how it learns the answer. The window then makes exactly this change itself.
func (s *Service) pageCall(ctx context.Context, method string, raw []byte) (any, error) {
	var p struct {
		ID, Method, Change string
		Input              json.RawMessage
	}
	waits := method == "private.page.wait"
	if ipc.Decode(raw, &p) != nil || p.ID == "" || waits != (p.Change != "") || waits != (p.Method == "") {
		return nil, invalid
	}
	if waits {
		return s.pageAnswer(ctx, p.ID, p.Change)
	}
	q, kept, err := s.changeQuestion(ctx, p.Method, p.Input)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, _, err := s.read()
	if err != nil {
		return nil, err
	}
	g, t := s.siteAccess(st, p.ID), s.turns[p.ID]
	// Without a turn nobody has begun anything.
	if g == nil || !g.page || t == nil || t.finishing || t.ask == nil {
		return nil, denied
	}
	if g.change != nil {
		return nil, busy
	}
	call, cancel := context.WithCancel(t.job)
	c := &pageChange{id: rand.Text(), cancel: cancel, done: make(chan struct{})}
	g.change = c
	ask := t.ask
	s.jobs.Go(func() {
		defer cancel()
		defer close(c.done)
		answer, err := ask(call, []agents.Question{q}, kept)
		c.allowed = err == nil && answer[q.ID] == "Approve" && call.Err() == nil
	})
	return map[string]string{"change": c.id}, nil
}

// pageAnswer holds a request of the window until the developer has decided. An empty answer
// means that the window has to ask again.
func (s *Service) pageAnswer(ctx context.Context, id, change string) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g := s.sites.runs[id]
	if g == nil || g.change == nil || g.change.id != change {
		return nil, stale
	}
	c := g.change
	s.mu.Unlock()
	answer := ""
	select {
	case <-c.done:
		answer = map[bool]string{true: "approved", false: "denied"}[c.allowed]
	case <-time.After(siteWait):
	case <-ctx.Done():
	}
	s.mu.Lock()
	// The access can have ended in the meantime.
	if g.change != c {
		return nil, stale
	}
	if answer != "" {
		g.change = nil
	}
	return map[string]string{"answer": answer}, nil
}

// ticketChange is what the page asks for. The window passes on exactly the same input afterwards.
type ticketChange struct {
	method                                  string
	ID, Scope, Title, Body, Status, Comment string
	Description                             *string
	// others are the names of further fields. Their values are identifiers of the ticket system,
	// which say nothing to a person. Only labels are words.
	others []string
}

func parseChange(method string, input json.RawMessage) (c ticketChange, ok bool) {
	var given map[string]any
	if json.Unmarshal(input, &c) != nil || json.Unmarshal(input, &given) != nil || c.ID == "" ||
		!slices.Contains([]string{"issue.create", "issue.edit", "issue.transition", "comment.create", "comment.edit"}, method) {
		return c, false
	}
	c.method = method
	for name, value := range given {
		name = strings.ToLower(name)
		list, several := value.([]any)
		if slices.Contains([]string{"type", "priority", "milestone", "sprint", "labels", "assignees", "components", "versions"}, name) &&
			(method == "issue.edit" || value != nil && value != "" && (!several || len(list) > 0)) {
			if name == "labels" && len(list) > 0 {
				words := make([]string, len(list))
				for i, label := range list {
					words[i] = fmt.Sprintf("%q", fmt.Sprint(label))
				}
				name += " (" + agents.OneLine(strings.Join(words, ", "), 300) + ")"
			}
			c.others = append(c.others, name)
		}
	}
	slices.Sort(c.others)
	return c, true
}

// changeQuestion words what the developer decides about, and what the conversation keeps of it.
func (s *Service) changeQuestion(ctx context.Context, method string, input json.RawMessage) (agents.Question, string, error) {
	c, ok := parseChange(method, input)
	if !ok {
		return agents.Question{}, "", invalid
	}
	var issue trackers.Issue
	if method != "issue.create" {
		var err error
		if issue, err = s.issue(ctx, c.ID); err != nil {
			return agents.Question{}, "", err
		}
	}
	q := agents.Question{ID: "change", Options: []string{"Deny", "Approve"}}
	title, text, kept := c.words(issue)
	q.Title = strings.TrimSpace(title + "\n" + text)
	switch a, _, err := s.assistance(); {
	case err == nil && a.On && a.Level == assist.Autopilot && strings.HasPrefix(method, "issue."):
		q.Note = "Autopilot can begin this ticket by itself."
	case method == "issue.create":
		q.Note = "The agent can change this ticket later in this run without asking again."
	}
	return q, cmp.Or(kept, title), nil
}

func (c ticketChange) words(issue trackers.Issue) (title, text, kept string) {
	name := issue.Key + " “" + agents.OneLine(issue.Title, 200) + "”"
	compare := func(before, after string) string { return "Before\n" + before + "\nAfter\n" + after }
	rest := ""
	if len(c.others) > 0 {
		rest = "\n\nOther fields: " + strings.Join(c.others, ", ")
	}
	switch c.method {
	case "issue.create":
		place := "Create a ticket in " + agents.OneLine(c.Scope, 100)
		if text = c.Title; c.Description != nil && *c.Description != "" {
			text += "\n\n" + *c.Description
		}
		return place + "?", text + rest, place + ": “" + agents.OneLine(c.Title, 200) + "”"
	case "issue.edit":
		before := cmp.Or(issue.Editable, issue.Description)
		after := before
		if c.Description != nil {
			after = *c.Description
		}
		return "Change " + name + "?", compare(issue.Title+"\n\n"+before, c.Title+"\n\n"+after+rest), ""
	case "issue.transition":
		to := c.Status
		for _, v := range issue.Transitions {
			if v.ID == c.Status {
				to = v.Name
			}
		}
		return "Move " + name + " to “" + agents.OneLine(to, 100) + "”?", "", ""
	case "comment.edit":
		title, text = "Change a comment on "+name+"?", c.Body
		for _, v := range issue.Comments {
			if v.ID == c.Comment {
				text = compare(cmp.Or(v.Editable, v.Body), c.Body)
			}
		}
		return title, text, ""
	}
	return "Comment on " + name + "?", c.Body, ""
}
