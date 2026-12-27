package trackers

import (
	"cmp"
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

// The tickets that Autopilot can take, by the choice of the developer.
const (
	QueueMine   = "mine"
	QueueSprint = "sprint"
	QueueLabel  = "label"

	// AutopilotLabel marks a ticket that Autopilot can take.
	AutopilotLabel = "autopilot"
)

// Queue reads the tickets in To do that an account has for Autopilot, the most urgent first and
// then the oldest. One page is more than anybody works off in a day.
func Queue(ctx context.Context, bindings []Binding, id, which string) ([]Issue, error) {
	c := live(ctx)
	c.readOnly = true
	return c.queue(bindings, id, which)
}

func (c *client) queue(bindings []Binding, id, which string) ([]Issue, error) {
	if which != QueueMine && which != QueueSprint && which != QueueLabel {
		return nil, invalid
	}
	if err := c.bind(id, bindings); err != nil {
		return nil, err
	}
	read := c.queuedJira
	if c.Provider == "github" {
		read = c.queuedGitHub
	}
	rows, err := read(which)
	if err != nil {
		return nil, err
	}
	// An epic is a list of tasks and none itself.
	return slices.DeleteFunc(rows, func(i Issue) bool { return i.Phase != "todo" || strings.EqualFold(i.Type, "epic") }), nil
}

func (c *client) queuedJira(which string) ([]Issue, error) {
	var projects []string
	for _, scope := range c.Scopes {
		if err := c.selectScope(scope, false); err != nil {
			return nil, err
		}
		projects = append(projects, c.container)
	}
	if len(projects) == 0 {
		return nil, nil
	}
	filter := map[string]string{
		QueueMine: "assignee = currentUser()", QueueSprint: "sprint in openSprints()", QueueLabel: `labels = "` + AutopilotLabel + `"`,
	}[which]
	found, _, err := c.search("project in ("+strings.Join(projects, ", ")+`) AND statusCategory = "To Do" AND `+filter+" ORDER BY priority DESC, created ASC", "", "")
	if err != nil {
		return nil, err
	}
	var rows []Issue
	for _, j := range found {
		var project struct{ Key string }
		if json.Unmarshal(j.Fields["project"], &project) != nil || !slices.Contains(c.Scopes, project.Key) {
			return nil, denied
		}
		c.scope, c.container = project.Key, c.Containers[project.Key]
		i, err := c.jira(j, true, "")
		if err != nil {
			return nil, err
		}
		rows = append(rows, i)
	}
	return rows, nil
}

// GitHub has neither sprints nor priorities.
func (c *client) queuedGitHub(which string) ([]Issue, error) {
	if which == QueueSprint {
		return nil, nil
	}
	params := url.Values{"state": {"open"}, "sort": {"created"}, "direction": {"asc"}, "per_page": {"100"}}
	if which == QueueLabel {
		params.Set("labels", AutopilotLabel)
	}
	var rows []Issue
	for _, scope := range c.Scopes {
		if err := c.selectScope(scope, false); err != nil {
			return nil, err
		}
		var data []githubIssue
		if err := c.call("GET", "/repos/"+c.scope+"/issues?"+params.Encode(), nil, &data); err != nil {
			return nil, err
		}
		for _, g := range data {
			mine := slices.ContainsFunc(g.Assignees, func(p person) bool { return p.identity() == c.Principal })
			if g.PullRequest != nil || which == QueueMine && !mine {
				continue
			}
			i, err := c.github(g, true)
			if err != nil {
				return nil, err
			}
			rows = append(rows, i)
		}
	}
	age := func(i Issue) int {
		n, _ := strconv.Atoi(i.Key[strings.LastIndexByte(i.Key, '#')+1:])
		return n
	}
	slices.SortStableFunc(rows, func(a, b Issue) int { return cmp.Or(strings.Compare(a.Scope, b.Scope), cmp.Compare(age(a), age(b))) })
	return rows, nil
}
