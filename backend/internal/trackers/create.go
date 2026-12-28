package trackers

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

func has(values []Option, id string) bool {
	return id != "" && slices.ContainsFunc(values, func(v Option) bool { return v.ID == id })
}

func allowed(values []Option, ids []string) bool {
	if len(ids) > 100 {
		return false
	}
	for i, id := range ids {
		if !has(values, id) || slices.Contains(ids[:i], id) {
			return false
		}
	}
	return true
}

// labelled reports whether a ticket can get these labels. GitHub has a list of them for each
// repository. Jira takes any word without a space.
func (f Fields) labelled(names []string) bool {
	if !f.NewLabels {
		return allowed(f.Labels, names)
	}
	unfit := func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }
	for i, name := range names {
		if name == "" || utf8.RuneCountInString(name) > 255 || strings.ContainsFunc(name, unfit) || slices.Contains(names[:i], name) {
			return false
		}
	}
	return len(names) <= 100
}

func (f Fields) valid(in create) bool {
	return (in.Type == "" && len(f.Types) == 0 || has(f.Types, in.Type)) &&
		(in.Priority == "" || has(f.Priorities, in.Priority)) &&
		(in.Milestone == "" || has(f.Milestones, in.Milestone)) &&
		(in.Sprint == "" || slices.Contains(sprintIDs(f.Sprints), in.Sprint)) &&
		allowed(f.Components, in.Components) && allowed(f.Versions, in.Versions) &&
		f.labelled(in.Labels) && allowed(f.Assignees, in.Assignees)
}

// Metadata is read again at dispatch. A stale picker cannot expand the selected scope. Only a form
// needs the labels of Jira, because a ticket takes any other one as well.
func (c *client) fields(form bool) (Fields, error) {
	var f Fields
	if c.Provider == "github" {
		path := "/repos/" + c.scope
		var labels []struct{ Name string }
		var accounts []person
		var milestones []struct {
			Number json.Number
			Title  string
		}
		together(
			func() {
				if c.call("GET", path+"/labels?per_page=100", nil, &labels) == nil {
					for _, l := range labels {
						f.Labels = append(f.Labels, Option{l.Name, l.Name})
					}
				}
			},
			func() {
				if c.call("GET", path+"/assignees?per_page=100", nil, &accounts) == nil {
					for _, a := range accounts {
						f.Assignees = append(f.Assignees, Option{a.Login, a.Login})
						if a.identity() == c.Principal {
							f.Me = a.Login
						}
					}
				}
			},
			func() {
				if c.call("GET", path+"/milestones?per_page=100", nil, &milestones) == nil {
					for _, m := range milestones {
						f.Milestones = append(f.Milestones, Option{m.Number.String(), m.Title})
					}
				}
			},
		)
		return f, nil
	}
	var project struct {
		IssueTypes []struct {
			ID, Name string
			Subtask  bool
		}
		Components, Versions []Option
	}
	var priorities []Option
	var err error
	together(
		func() { err = c.call("GET", "/rest/api/3/project/"+c.container, nil, &project) },
		func() {
			if c.call("GET", "/rest/api/3/priority", nil, &priorities) == nil {
				f.Priorities = priorities
			}
		},
		func() { f.Assignees = c.people() },
		func() { f.Sprints = c.sprints() },
		func() {
			if form {
				f.Labels = c.labels()
			}
		},
	)
	if err != nil {
		return Fields{}, err
	}
	for _, kind := range project.IssueTypes {
		if !kind.Subtask && (kind.Name == "Task" || kind.Name == "Bug" || kind.Name == "Story") {
			f.Types = append(f.Types, Option{kind.ID, kind.Name})
		}
	}
	if len(f.Types) == 0 {
		return f, denied
	}
	f.Components, f.Versions, f.Me, f.NewLabels = project.Components, project.Versions, c.Principal, true
	return f, nil
}

// labels lists what the tickets of the Jira site are labelled with. Whoever misses one can type it.
func (c *client) labels() []Option {
	var page struct{ Values []string }
	if c.call("GET", "/rest/api/3/label?maxResults=1000", nil, &page) != nil {
		return nil
	}
	return named(page.Values)
}

// named turns names that are their own ids into options.
func named(names []string) []Option {
	list := make([]Option, 0, len(names))
	for _, name := range names {
		list = append(list, Option{name, name})
	}
	return list
}

// newSprint finds the field that takes the sprint of a new ticket. Jira refuses the whole
// ticket when the field is not on the create screen of its type.
func (c *client) newSprint(kind string) (string, error) {
	var meta struct {
		Fields []struct {
			FieldID string
			Schema  struct{ Custom string }
		}
	}
	if err := c.call("GET", "/rest/api/3/issue/createmeta/"+c.container+"/issuetypes/"+kind+"?maxResults=200", nil, &meta); err != nil {
		return "", err
	}
	for _, field := range meta.Fields {
		if strings.HasSuffix(field.Schema.Custom, sprintField) && customField(field.FieldID) {
			return field.FieldID, nil
		}
	}
	return "", invalid
}

func (c *client) create(in create) (Issue, error) {
	if c.Provider == "github" {
		body := map[string]any{"title": strings.TrimSpace(in.Title), "body": in.Description}
		if len(in.Labels) > 0 {
			body["labels"] = in.Labels
		}
		if len(in.Assignees) > 0 {
			body["assignees"] = in.Assignees
		}
		if in.Milestone != "" {
			n, err := strconv.Atoi(in.Milestone)
			if err != nil || n <= 0 {
				return Issue{}, invalid
			}
			body["milestone"] = n
		}
		var g githubIssue
		if err := c.call("POST", "/repos/"+c.scope+"/issues", body, &g); err != nil {
			return Issue{}, err
		}
		issue, err := c.github(g, false)
		if err != nil {
			return Issue{}, unknown
		}
		return issue, nil
	}
	if in.Type == "" || len(in.Assignees) > 1 {
		return Issue{}, invalid
	}
	fields := map[string]any{
		"summary": strings.TrimSpace(in.Title), "project": ref(c.container), "issuetype": ref(in.Type),
	}
	if in.Description != "" {
		if hasRichMarkdown(in.Description) {
			fields["description"] = markdownToADF(in.Description, nil)
		} else {
			fields["description"] = document(in.Description)
		}
	}
	if in.Priority != "" {
		fields["priority"] = ref(in.Priority)
	}
	if len(in.Assignees) > 0 {
		person, err := assignee(in.Assignees)
		if err != nil {
			return Issue{}, err
		}
		fields["assignee"] = person
	}
	if len(in.Labels) > 0 {
		fields["labels"] = in.Labels
	}
	if len(in.Components) > 0 {
		fields["components"] = refs(in.Components)
	}
	if len(in.Versions) > 0 {
		fields["fixVersions"] = refs(in.Versions)
	}
	if in.Sprint != "" {
		key, err := c.newSprint(in.Type)
		if err != nil {
			return Issue{}, err
		}
		if fields[key], err = numbered(in.Sprint); err != nil {
			return Issue{}, err
		}
	}
	var j jiraIssue
	if err := c.call("POST", "/rest/api/3/issue", map[string]any{"fields": fields}, &j); err != nil {
		return Issue{}, err
	}
	if !number.MatchString(j.ID) || !strings.HasPrefix(j.Key, c.scope+"-") {
		return Issue{}, unknown
	}
	// Jira confirms the immutable id on creation. Reopen it by id rather than
	// resending the create if subsequent detail retrieval fails.
	return Issue{ID: strings.Join([]string{c.ID, c.container, j.ID, j.ID}, "."), Key: j.Key, Source: "jira", Scope: c.scope, Title: strings.TrimSpace(in.Title), Labels: in.Labels}, nil
}
