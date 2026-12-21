package trackers

import (
	"encoding/json"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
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
	Milestone          struct{ Title string }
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

type adf struct {
	Type    string `json:"type"`
	Text    string `json:"text,omitempty"`
	Content []adf  `json:"content,omitempty"`
}

func (a adf) plain() string {
	var b strings.Builder
	var write func(adf, int)
	write = func(node adf, depth int) {
		if depth > 64 {
			return
		}
		b.WriteString(node.Text)
		for _, child := range node.Content {
			write(child, depth+1)
		}
		switch node.Type {
		case "hardBreak", "heading", "paragraph", "codeBlock":
			b.WriteByte('\n')
		}
	}
	write(a, 0)
	return strings.TrimSuffix(b.String(), "\n")
}

func document(text string) any {
	var paragraphs []adf
	for line := range strings.SplitSeq(text, "\n") {
		p := adf{Type: "paragraph"}
		if line != "" {
			p.Content = []adf{{Type: "text", Text: line}}
		}
		paragraphs = append(paragraphs, p)
	}
	return map[string]any{"type": "doc", "version": 1, "content": paragraphs}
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
	}
	for _, l := range g.Labels {
		i.Labels = append(i.Labels, l.Name)
	}
	if !summary {
		i.Description = g.Body
		i.Milestone = g.Milestone.Title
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
	switch f.Status.StatusCategory.Key {
	case "done":
		i.Phase = "done"
	case "indeterminate":
		i.Phase = "active"
	}
	if f.Assignee.identity() != "" {
		i.Assignees = []string{f.Assignee.name(c.Principal)}
	}
	if !summary {
		i.Description = f.Description.plain()
		i.Due = f.DueDate
		for _, component := range f.Components {
			i.Components = append(i.Components, component.Name)
		}
		for _, version := range f.FixVersions {
			i.FixVersions = append(i.FixVersions, version.Name)
		}
		// Field IDs vary by Jira site. Use only this issue’s expanded schema.
		for key, field := range j.Schema {
			if !strings.HasPrefix(key, "customfield_") || !number.MatchString(strings.TrimPrefix(key, "customfield_")) {
				continue
			}
			if strings.HasSuffix(field.Custom, ":gh-sprint") {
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
	return i, nil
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
				if strings.HasSuffix(f.Schema.Custom, ":gh-sprint") && strings.HasPrefix(f.ID, "customfield_") {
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

	params := url.Values{"jql": {"project = " + c.container + " ORDER BY updated DESC"}, "maxResults": {"100"}, "fields": {"summary,updated,project,assignee,reporter,status,issuetype,priority,labels"}}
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

func (c *client) read(full bool) (Issue, error) {
	var issue Issue
	var err error
	if c.Provider == "github" {
		var g githubIssue
		if err = c.call("GET", c.path(), nil, &g); err != nil {
			return Issue{}, err
		}
		if g.ID.String() != c.issueID || g.Number.String() != c.issueNumber {
			return Issue{}, denied
		}
		issue, err = c.github(g, false)
	} else {
		var j jiraIssue
		path := c.path()
		if full {
			path += "?expand=names,schema"
		}
		if err = c.call("GET", path, nil, &j); err != nil {
			return Issue{}, err
		}
		if j.ID != c.issueID || c.issueID != c.issueNumber {
			return Issue{}, denied
		}
		issue, err = c.jira(j, false, "")
	}
	if err != nil || !full {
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
	size := len(i.Description)
	for _, row := range rows {
		var body string
		if c.Provider == "jira" {
			var doc adf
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
		size += len(body)
		if size > 400<<10 {
			i.Incomplete = true
			break
		}
		if !number.MatchString(row.ID.String()) || row.Updated == "" {
			return unavailable
		}
		i.Comments = append(i.Comments, Comment{row.ID.String(), row.Updated, row.Author.name(c.Principal), body, row.Author.identity() == c.Principal, row.Created != row.Updated})
	}
	return nil
}

func (c *client) validText(title, description string) bool {
	limit := 256
	if c.Provider == "jira" {
		limit = 255
	}
	return strings.TrimSpace(title) != "" && utf8.RuneCountInString(title) <= limit && utf8.RuneCountInString(description) <= 32000
}

func (c *client) change(method string, in change, issue Issue) error {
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
				fields["description"] = document(*in.Description)
			}
			return c.call("PUT", c.path(), map[string]any{"fields": fields}, nil)
		}
		fields["title"] = strings.TrimSpace(*in.Title)
		if in.Description != nil {
			fields["body"] = *in.Description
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
			} else {
				verb = "PATCH"
				path = "/repos/" + c.scope + "/issues/comments/" + in.Comment
			}
		}
		return c.call(verb, path, fields, nil)
	}
	return invalid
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
			(input.Description == nil || after.Description == *input.Description)
	case "issue.transition":
		return slices.ContainsFunc(before.Transitions, func(t Option) bool { return t.ID == input.Status && t.Name == after.Status })
	case "comment.edit":
		return slices.ContainsFunc(after.Comments, func(c Comment) bool { return c.ID == input.Comment && c.Own && c.Body == input.Body })
	case "comment.create":
		return slices.ContainsFunc(after.Comments, func(c Comment) bool {
			return c.Own && c.Body == input.Body && !slices.ContainsFunc(before.Comments, func(previous Comment) bool { return c.ID == previous.ID })
		})
	}
	return false
}
