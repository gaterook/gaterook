package trackers

import (
	"encoding/json"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

type person struct {
	ID                            json.Number
	AccountID, Login, DisplayName string
}

func (p person) identity() string {
	if p.AccountID != "" {
		return p.AccountID
	}
	return p.ID.String()
}
func (p person) name(self string) string {
	if self != "" && self == p.identity() {
		return "You"
	}
	name := p.DisplayName
	if name == "" {
		name = strings.TrimPrefix(p.Login, "@")
	}
	// These labels have special meaning in the task assignee filter.
	if self != "" && (name == "You" || name == "Unassigned") {
		return name + " (user)"
	}
	return name
}

type githubIssue struct {
	ID, Number         json.Number
	PullRequest        json.RawMessage `json:"pull_request"`
	Updated            string          `json:"updated_at"`
	Title, Body, State string
	User               person
	Assignees          []person
	Labels             []struct{ Name string }
	Milestone          struct {
		Number json.Number
		Title  string
	}
}

type jiraIssue struct {
	ID, Key string
	Fields  map[string]json.RawMessage
	Names   map[string]string
	Schema  map[string]struct{ Type, Custom string }
}

type jiraFields struct {
	Summary, Updated        string
	Description             adf
	Project                 struct{ ID, Key, Name string }
	DueDate                 string
	Components, FixVersions []Option
	Assignee, Reporter      person
	Labels                  []string
	Status                  struct {
		Name           string
		StatusCategory struct{ Key string }
	}
	Priority, IssueType Option
}

func (c *client) github(g githubIssue, summary bool) (Issue, error) {
	if g.PullRequest != nil || !number.MatchString(g.ID.String()) || !number.MatchString(g.Number.String()) || g.Updated == "" {
		return Issue{}, denied
	}
	i := Issue{ID: strings.Join([]string{c.ID, c.container, g.ID.String(), g.Number.String()}, "."), Source: "github", Scope: c.scope, Key: strings.Split(c.scope, "/")[1] + "#" + g.Number.String(), Type: "Issue", Title: g.Title, Revision: g.Updated, Phase: "todo", Status: "Open", Reporter: g.User.name(c.Principal)}
	if g.State == "closed" {
		i.Status = "Closed"
		i.Phase = "done"
	}
	for _, a := range g.Assignees {
		i.Assignees = append(i.Assignees, a.name(c.Principal))
		i.now.Assignees = append(i.now.Assignees, Option{a.Login, a.Login})
	}
	for _, l := range g.Labels {
		i.Labels = append(i.Labels, l.Name)
		i.now.Labels = append(i.now.Labels, Option{l.Name, l.Name})
	}
	if !summary {
		i.Description = g.Body
		i.Milestone = g.Milestone.Title
		if n := g.Milestone.Number.String(); n != "" {
			i.now.Milestones = []Option{{n, g.Milestone.Title}}
		}
		i.Transitions = []Option{{"open", "Open"}, {"closed", "Closed"}}
	}
	return i, nil
}

func (c *client) jira(j jiraIssue, summary bool, sprint string) (Issue, error) {
	var f jiraFields
	data, err := json.Marshal(j.Fields)
	if err != nil || json.Unmarshal(data, &f) != nil || !number.MatchString(j.ID) || f.Project.ID != c.container || f.Project.Key != c.scope || f.Updated == "" {
		return Issue{}, denied
	}
	i := Issue{ID: strings.Join([]string{c.ID, c.container, j.ID, j.ID}, "."), Source: "jira", Scope: c.scope, Key: j.Key, Title: f.Summary, Revision: f.Updated, Phase: "todo", Status: f.Status.Name, Type: f.IssueType.Name, Priority: f.Priority.Name, Reporter: f.Reporter.name(c.Principal), Labels: f.Labels}
	i.Project = f.Project.Name
	i.now = Fields{Types: known(f.IssueType), Priorities: known(f.Priority), Assignees: []Option{{unassigned, "Unassigned"}}, Components: f.Components, Versions: f.FixVersions}
	switch f.Status.StatusCategory.Key {
	case "done":
		i.Phase = "done"
	case "indeterminate":
		i.Phase = "active"
	}
	if f.Assignee.identity() != "" {
		i.Assignees = []string{f.Assignee.name(c.Principal)}
		i.now.Assignees = []Option{{f.Assignee.AccountID, f.Assignee.DisplayName}}
	}
	// The task sources of a project look for a keyword in these too.
	for _, component := range f.Components {
		i.Components = append(i.Components, component.Name)
	}
	if !summary {
		i.Description, i.Rich, i.text = f.Description.plain(), f.Description.rich(), f.Description
		i.Due = f.DueDate
		for _, version := range f.FixVersions {
			i.FixVersions = append(i.FixVersions, version.Name)
		}
		// Field IDs vary by Jira site. Use only this issue’s expanded schema.
		for key, field := range j.Schema {
			if !customField(key) {
				continue
			}
			if strings.HasSuffix(field.Custom, sprintField) {
				sprint = key
			}
			if field.Type == "number" && (strings.EqualFold(j.Names[key], "Story Points") || strings.EqualFold(j.Names[key], "Story point estimate")) {
				var points json.Number
				if json.Unmarshal(j.Fields[key], &points) == nil && points != "" {
					i.Points = points.String()
				}
			}
		}
	}
	if raw := j.Fields[sprint]; sprint != "" && len(raw) > 0 && json.Unmarshal(raw, &i.Sprints) != nil {
		i.Incomplete = true
	}
	for _, s := range i.Sprints {
		if s.open() {
			i.now.Sprints = append(i.now.Sprints, s)
		}
	}
	return i, nil
}

func known(o Option) []Option {
	if o.ID == "" {
		return nil
	}
	return []Option{o}
}

func (c *client) list(cursor string) (Page, error) {
	grant, err := c.issueGrant()
	if err != nil {
		return Page{}, err
	}
	at, err := resumeIssues(cursor, grant)
	if err != nil {
		return Page{}, err
	}
	p := Page{Issues: []Issue{}}
	sprint := ""
	if c.Provider == "jira" {
		var fields []struct {
			ID, Name string
			Schema   struct{ Custom string }
		}
		if err := c.call("GET", "/rest/api/3/field", nil, &fields); err == nil {
			for _, f := range fields {
				if strings.HasSuffix(f.Schema.Custom, sprintField) && strings.HasPrefix(f.ID, "customfield_") {
					sprint = f.ID
					break
				}
			}
		} else {
			p.Partial = true
		}
	}
	// Bound network work and leave room for the IPC envelope. A position
	// always points to the first result that the renderer has not received.
	const budget = 720 << 10
	seen := map[string]bool{}
	size := 0
pages:
	for n := 0; n < 12 && at.scope < len(c.Scopes) && len(p.Issues) < 1000; n++ {
		if scope := c.Scopes[at.scope]; n == 0 || scope != c.scope {
			if err := c.selectScope(scope, false); err != nil {
				return Page{}, err
			}
		}
		rows, next, err := c.issueRows(at, sprint)
		if err != nil {
			return Page{}, err
		}
		if at.first != "" {
			start := slices.IndexFunc(rows, func(row Issue) bool { return row.ID == at.first })
			if start < 0 {
				return Page{}, stale
			}
			rows = rows[start:]
		}
		for _, row := range rows {
			if seen[row.ID] {
				continue
			}
			seen[row.ID] = true
			data, err := json.Marshal(row)
			if err != nil || len(data) > budget {
				// A single oversized summary cannot fit even on an empty page.
				p.Partial = true
				continue
			}
			if len(p.Issues) >= 1000 || size+len(data) > budget {
				at.first = row.ID
				break pages
			}
			size += len(data)
			p.Issues = append(p.Issues, row)
		}
		at = next
	}
	if at.scope < len(c.Scopes) {
		p.Next = at.save(grant)
	}
	slices.SortStableFunc(p.Issues, func(a, b Issue) int { return strings.Compare(b.Revision, a.Revision) })
	return p, nil
}

func (c *client) issueRows(at issuePosition, sprint string) ([]Issue, issuePosition, error) {
	var rows []Issue
	next := issuePosition{scope: at.scope + 1, page: 1}
	if c.Provider == "github" {
		var data []githubIssue
		if err := c.call("GET", "/repos/"+c.scope+"/issues?sort=updated&state=all&per_page=100&page="+strconv.Itoa(at.page), nil, &data); err != nil {
			return nil, next, err
		}
		for _, g := range data {
			if g.PullRequest != nil {
				continue
			}
			i, err := c.github(g, true)
			if err != nil {
				return nil, next, err
			}
			rows = append(rows, i)
		}
		if len(data) == 100 {
			next = issuePosition{scope: at.scope, page: at.page + 1}
		}
		return rows, next, nil
	}

	params := url.Values{"jql": {"project = " + c.container + " ORDER BY updated DESC"}, "maxResults": {"100"}, "fields": {"summary,updated,project,assignee,reporter,status,issuetype,priority,labels,components"}}
	if sprint != "" {
		params.Set("fields", params.Get("fields")+","+sprint)
	}
	if at.token != "" {
		params.Set("nextPageToken", at.token)
	}
	var data struct {
		Issues        []jiraIssue
		NextPageToken string
	}
	if err := c.call("GET", "/rest/api/3/search/jql?"+params.Encode(), nil, &data); err != nil {
		if at.token != "" && err == invalid {
			// Jira may invalidate a previously accepted continuation.
			return nil, next, stale
		}
		return nil, next, err
	}
	for _, j := range data.Issues {
		i, err := c.jira(j, true, sprint)
		if err != nil {
			return nil, next, err
		}
		rows = append(rows, i)
	}
	if token := data.NextPageToken; token != "" {
		if token == at.token || !visible(token, 8192) {
			return nil, next, stale
		}
		next = issuePosition{scope: at.scope, token: token}
	}
	return rows, next, nil
}

func (c *client) path() string {
	if c.Provider == "jira" {
		return "/rest/api/3/issue/" + c.issueID
	}
	return "/repos/" + c.scope + "/issues/" + c.issueNumber
}

// issue reads the ticket alone. Only the schema tells which field of a Jira site holds the sprint or the points.
func (c *client) issue(schema bool) (Issue, error) {
	if c.Provider == "github" {
		var g githubIssue
		if err := c.call("GET", c.path(), nil, &g); err != nil {
			return Issue{}, err
		}
		if g.ID.String() != c.issueID || g.Number.String() != c.issueNumber {
			return Issue{}, denied
		}
		return c.github(g, false)
	}
	var j jiraIssue
	path := c.path()
	if schema {
		path += "?expand=names,schema"
	}
	if err := c.call("GET", path, nil, &j); err != nil {
		return Issue{}, err
	}
	if j.ID != c.issueID || c.issueID != c.issueNumber {
		return Issue{}, denied
	}
	return c.jira(j, false, "")
}

// read also brings the comments and the statuses that the ticket can get.
func (c *client) read() (Issue, error) {
	issue, err := c.issue(true)
	if err != nil {
		return issue, err
	}
	if c.Provider == "jira" {
		var t struct {
			Transitions []struct {
				ID string
				To Option
			}
		}
		if err = c.call("GET", c.path()+"/transitions", nil, &t); err != nil {
			return Issue{}, err
		}
		for _, tr := range t.Transitions {
			if number.MatchString(tr.ID) {
				issue.Transitions = append(issue.Transitions, Option{tr.ID, tr.To.Name})
			}
		}
	}
	err = c.comments(&issue)
	return issue, err
}

func (c *client) comments(i *Issue) error {
	type record struct {
		ID               json.Number
		Body             json.RawMessage
		Author, User     person
		Created, Updated string
		CreatedAt        string `json:"created_at"`
		UpdatedAt        string `json:"updated_at"`
	}
	var rows []record
	if c.Provider == "jira" {
		var result struct {
			Comments []record
			Total    int
		}
		if err := c.call("GET", c.path()+"/comment?maxResults=100", nil, &result); err != nil {
			return err
		}
		rows = result.Comments
		i.Incomplete = result.Total > len(rows)
	} else {
		if err := c.call("GET", c.path()+"/comments?per_page=100", nil, &rows); err != nil {
			return err
		}
		i.Incomplete = len(rows) == 100
	}
	size := ipc.Size(i.Description)
	for _, row := range rows {
		var body string
		var doc adf
		if c.Provider == "jira" {
			if json.Unmarshal(row.Body, &doc) != nil {
				return unavailable
			}
			body = doc.plain()
		} else {
			if json.Unmarshal(row.Body, &body) != nil {
				return unavailable
			}
			row.Author = row.User
			row.Updated = row.UpdatedAt
			row.Created = row.CreatedAt
		}
		size += ipc.Size(body)
		if size > textRoom {
			i.Incomplete = true
			break
		}
		if !number.MatchString(row.ID.String()) || row.Updated == "" {
			return unavailable
		}
		i.Comments = append(i.Comments, Comment{row.ID.String(), row.Updated, row.Author.name(c.Principal), body, row.Author.identity() == c.Principal, row.Created != row.Updated, doc.rich(), doc})
	}
	i.fit()
	return nil
}

func (c *client) validText(title, description string) bool {
	limit := 256
	if c.Provider == "jira" {
		limit = 255
	}
	return strings.TrimSpace(title) != "" && utf8.RuneCountInString(title) <= limit && utf8.RuneCountInString(description) <= 32000
}

func (c *client) change(method string, in change, issue Issue, sprint string) error {
	fields := map[string]any{}
	jira := c.Provider == "jira"
	switch method {
	case "issue.edit":
		if in.Title == nil || !c.validText(*in.Title, "") || in.Description != nil && !c.validText(*in.Title, *in.Description) {
			return invalid
		}
		if jira {
			fields["summary"] = strings.TrimSpace(*in.Title)
			if in.Description != nil {
				fields["description"] = issue.text.revise(*in.Description)
			}
			if err := c.fill(fields, in.picks, sprint); err != nil {
				return err
			}
			return c.call("PUT", c.path(), map[string]any{"fields": fields}, nil)
		}
		fields["title"] = strings.TrimSpace(*in.Title)
		if in.Description != nil {
			fields["body"] = *in.Description
		}
		if err := c.fill(fields, in.picks, ""); err != nil {
			return err
		}
		return c.call("PATCH", c.path(), fields, nil)
	case "issue.transition":
		if !has(issue.Transitions, in.Status) {
			return denied
		}
		if jira {
			return c.call("POST", c.path()+"/transitions", map[string]any{"transition": map[string]string{"id": in.Status}}, nil)
		}
		return c.call("PATCH", c.path(), map[string]string{"state": in.Status}, nil)
	case "comment.create", "comment.edit":
		if strings.TrimSpace(in.Body) == "" || utf8.RuneCountInString(in.Body) > 10000 {
			return invalid
		}
		path, verb := c.path()+"/comments", "POST"
		fields["body"] = in.Body
		if jira {
			path = c.path() + "/comment"
			fields["body"] = document(in.Body)
		}
		if method == "comment.edit" {
			idx := slices.IndexFunc(issue.Comments, func(m Comment) bool { return m.ID == in.Comment && m.Own })
			if idx < 0 {
				return denied
			}
			if issue.Comments[idx].Revision != in.CommentRevision {
				return stale
			}
			if jira {
				verb = "PUT"
				path += "/" + in.Comment
				fields["body"] = issue.Comments[idx].text.revise(in.Body)
			} else {
				verb = "PATCH"
				path = "/repos/" + c.scope + "/issues/comments/" + in.Comment
			}
		}
		return c.call(verb, path, fields, nil)
	}
	return invalid
}

// saved is how the tracker shows a text that was written over another one. An
// empty cell of a table, for instance, stays in Jira.
func (i Issue) saved(old adf, text string) string {
	if i.Source == "jira" {
		return old.revise(text).plain()
	}
	return text
}

// A provider can accept a request but ignore an unsupported field. A read-back
// mismatch is uncertain; never retry an action merely because it timed out.
func confirmed(method string, input change, before, after Issue) bool {
	if before.ID != after.ID {
		return false
	}
	switch method {
	case "issue.edit":
		return input.Title != nil && after.Title == strings.TrimSpace(*input.Title) &&
			(input.Description == nil || after.Description == before.saved(before.text, *input.Description)) && input.holds(after.now.picked())
	case "issue.transition":
		return slices.ContainsFunc(before.Transitions, func(t Option) bool { return t.ID == input.Status && t.Name == after.Status })
	case "comment.edit":
		idx := slices.IndexFunc(before.Comments, func(c Comment) bool { return c.ID == input.Comment })
		if idx < 0 {
			return false
		}
		want := before.saved(before.Comments[idx].text, input.Body)
		return slices.ContainsFunc(after.Comments, func(c Comment) bool { return c.ID == input.Comment && c.Own && c.Body == want })
	case "comment.create":
		want := before.saved(adf{}, input.Body)
		return slices.ContainsFunc(after.Comments, func(c Comment) bool {
			return c.Own && c.Body == want && !slices.ContainsFunc(before.Comments, func(previous Comment) bool { return c.ID == previous.ID })
		})
	}
	return false
}
