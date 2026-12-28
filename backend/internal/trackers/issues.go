package trackers

import (
	"encoding/json"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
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
	Closed             string          `json:"closed_at"`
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
	ID, Key        string
	Fields         map[string]json.RawMessage
	RenderedFields struct{ Description string }
	Names          map[string]string
	Schema         map[string]struct{ Type, Custom string }
}

type jiraRef struct {
	ID     string
	Key    string
	Fields struct {
		Summary   string
		Status    jiraStatus
		IssueType Option
	}
}

type jiraIssueLink struct {
	ID   string
	Type struct {
		Name, Inward, Outward string
	}
	InwardIssue  *jiraRef
	OutwardIssue *jiraRef
}

type jiraFields struct {
	Summary, Updated        string
	Description             adf
	Project                 struct{ ID, Key, Name string }
	DueDate                 string
	Components, FixVersions []Option
	Assignee, Reporter      person
	Labels                  []string
	Attachment              []jiraFile
	Status                  jiraStatus
	Priority, IssueType     Option
	Parent                  *jiraRef
	Subtasks                []jiraRef
	IssueLinks              []jiraIssueLink
	// Jira says only when the category of a status changed, not when the status did.
	StatusCategoryChangeDate string
}

// jiraTime is how Jira writes a time.
const jiraTime = "2006-01-02T15:04:05.000-0700"

// moment writes the time of a tracker in the one way that every reader of an issue knows. A
// time that nobody can read is as good as none.
func moment(layout, text string) string {
	at, err := time.Parse(layout, text)
	if err != nil {
		return ""
	}
	return at.UTC().Format(time.RFC3339)
}

type jiraStatus struct {
	Name           string
	StatusCategory struct{ Key string }
}

func (s jiraStatus) phase() string {
	switch s.StatusCategory.Key {
	case "done":
		return "done"
	case "indeterminate":
		return "active"
	}
	return "todo"
}

func (c *client) linkedIssue(ref jiraRef, relationship string) (LinkedIssue, bool) {
	if !issueKeyRe.MatchString(ref.Key) {
		return LinkedIssue{}, false
	}
	item := LinkedIssue{
		Key:          ref.Key,
		Title:        strings.TrimSpace(ref.Fields.Summary),
		Status:       ref.Fields.Status.Name,
		Type:         ref.Fields.IssueType.Name,
		Relationship: strings.TrimSpace(relationship),
	}
	if ref.Fields.Status.Name != "" {
		item.Phase = ref.Fields.Status.phase()
	}
	if site.MatchString(c.Host) {
		item.URL = "https://" + c.Host + "/browse/" + ref.Key
	}
	if proj, _, ok := strings.Cut(ref.Key, "-"); ok && number.MatchString(ref.ID) && slices.Contains(c.Scopes, proj) {
		if container := c.Containers[proj]; container != "" {
			item.ID = strings.Join([]string{c.ID, container, ref.ID, ref.ID}, ".")
		}
	}
	return item, true
}

func (c *client) github(g githubIssue, summary bool) (Issue, error) {
	if g.PullRequest != nil || !number.MatchString(g.ID.String()) || !number.MatchString(g.Number.String()) || g.Updated == "" {
		return Issue{}, denied
	}
	i := Issue{ID: strings.Join([]string{c.ID, c.container, g.ID.String(), g.Number.String()}, "."), Source: "github", Scope: c.scope, Key: strings.Split(c.scope, "/")[1] + "#" + g.Number.String(), Type: "Issue", Title: g.Title, Revision: g.Updated, Phase: "todo", Status: "Open", Reporter: g.User.name(c.Principal)}
	if g.State == "closed" {
		i.Status = "Closed"
		i.Phase = "done"
		i.Moved = moment(time.RFC3339, g.Closed)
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
		i.Transitions = []Transition{{Option{"open", "Open"}, "todo"}, {Option{"closed", "Closed"}, "done"}}
	}
	return i, nil
}

func (c *client) jira(j jiraIssue, summary bool, sprint string) (Issue, error) {
	var f jiraFields
	data, err := json.Marshal(j.Fields)
	if err != nil || json.Unmarshal(data, &f) != nil || !number.MatchString(j.ID) || f.Project.ID != c.container || f.Project.Key != c.scope || f.Updated == "" {
		return Issue{}, denied
	}
	i := Issue{ID: strings.Join([]string{c.ID, c.container, j.ID, j.ID}, "."), Source: "jira", Scope: c.scope, Key: j.Key, Title: f.Summary, Revision: f.Updated, Phase: f.Status.phase(), Status: f.Status.Name, Type: f.IssueType.Name, Priority: f.Priority.Name, Reporter: f.Reporter.name(c.Principal), Labels: f.Labels}
	i.Project = f.Project.Name
	i.Moved = moment(jiraTime, f.StatusCategoryChangeDate)
	i.now = Fields{Types: known(f.IssueType), Priorities: known(f.Priority), Assignees: []Option{{unassigned, "Unassigned"}}, Labels: named(f.Labels), Components: f.Components, Versions: f.FixVersions}
	if f.Assignee.identity() != "" {
		i.Assignees = []string{f.Assignee.name(c.Principal)}
		i.now.Assignees = []Option{{f.Assignee.AccountID, f.Assignee.DisplayName}}
	}
	// The task sources of a project look for a keyword in these too.
	for _, component := range f.Components {
		i.Components = append(i.Components, component.Name)
	}
	if !summary {
		i.Files = files(f.Attachment)
		i.rendered = j.RenderedFields.Description
		media := newMediaMap(i.Files, i.rendered)
		i.media = media
		i.Description, i.Rich, i.Editable, i.text = f.Description.plain(), f.Description.richWith(media), f.Description.markdown(media), f.Description
		i.Due = f.DueDate
		for _, version := range f.FixVersions {
			i.FixVersions = append(i.FixVersions, version.Name)
		}
		if f.Parent != nil {
			if parent, ok := c.linkedIssue(*f.Parent, "Parent"); ok {
				i.Parent = &parent
			}
		}
		for _, sub := range f.Subtasks {
			if item, ok := c.linkedIssue(sub, ""); ok {
				i.Subtasks = append(i.Subtasks, item)
			}
		}
		for _, link := range f.IssueLinks {
			if link.OutwardIssue != nil {
				rel := link.Type.Outward
				if rel == "" {
					rel = link.Type.Name
				}
				if item, ok := c.linkedIssue(*link.OutwardIssue, rel); ok {
					i.IssueLinks = append(i.IssueLinks, item)
				}
			}
			if link.InwardIssue != nil {
				rel := link.Type.Inward
				if rel == "" {
					rel = link.Type.Name
				}
				if item, ok := c.linkedIssue(*link.InwardIssue, rel); ok {
					i.IssueLinks = append(i.IssueLinks, item)
				}
			}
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

// One answer bounds the network work and leaves room for the IPC envelope.
const (
	maxRows = 1000
	budget  = 720 << 10
)

// sprintColumn names the custom field that holds the sprints. A site can have
// hundreds of fields, and each one counts against the quota.
func (c *client) sprintColumn() (string, error) {
	if c.Provider != "jira" {
		return "", nil
	}
	if name, ok := c.memory.column(c.Binding); ok {
		return name, nil
	}
	var fields []struct {
		ID, Name string
		Schema   struct{ Custom string }
	}
	if err := c.call("GET", "/rest/api/3/field", nil, &fields); err != nil {
		return "", err
	}
	name := ""
	for _, f := range fields {
		if strings.HasSuffix(f.Schema.Custom, sprintField) && strings.HasPrefix(f.ID, "customfield_") {
			name = f.ID
			break
		}
	}
	c.memory.setColumn(c.Binding, name)
	return name, nil
}

// changes reads only the tickets that changed since a time. A window that keeps
// its list asks for them again and again, so they must cost next to nothing.
// It answers STALE when the window has to read the list anew.
func (c *client) changes(since time.Time) (Page, error) {
	elapsed := time.Since(since)
	if elapsed < 0 || elapsed > 7*24*time.Hour {
		return Page{}, stale
	}
	read := c.changedJira
	if c.Provider == "github" {
		read = c.changedGitHub
	}
	rows, err := read(elapsed)
	if err != nil {
		return Page{}, err
	}
	if len(rows) > maxRows {
		return Page{}, stale
	}
	p := Page{Issues: append([]Issue{}, rows...)}
	if data, err := json.Marshal(p); err != nil || len(data) > budget {
		return Page{}, stale
	}
	return p, nil
}

// The search of Jira covers all selected projects at once. Its index can be a
// few minutes behind, and a relative date needs no time zone.
func (c *client) changedJira(elapsed time.Duration) ([]Issue, error) {
	sprint, err := c.sprintColumn()
	if err != nil {
		return nil, err
	}
	var projects []string
	for _, scope := range c.Scopes {
		if err := c.selectScope(scope, false); err != nil {
			return nil, err
		}
		projects = append(projects, c.container)
	}
	minutes := int(elapsed/time.Minute) + 6
	jql := "project in (" + strings.Join(projects, ", ") + `) AND updated >= "-` + strconv.Itoa(minutes) + `m" ORDER BY updated DESC`
	var rows []Issue
	token := ""
	for range maxRows / 100 {
		found, next, err := c.search(jql, token, sprint)
		if err == invalid {
			// Jira refuses a query for a project that the account cannot see any more.
			return nil, stale
		}
		if err != nil {
			return nil, err
		}
		for _, j := range found {
			var project struct{ Key string }
			if json.Unmarshal(j.Fields["project"], &project) != nil || !slices.Contains(c.Scopes, project.Key) {
				return nil, denied
			}
			c.scope, c.container = project.Key, c.Containers[project.Key]
			i, err := c.jira(j, true, sprint)
			if err != nil {
				return nil, err
			}
			rows = append(rows, i)
		}
		if next == "" {
			return rows, nil
		}
		token = next
	}
	return nil, stale
}

// GitHub takes an exact time. An hour more covers a clock that is wrong.
func (c *client) changedGitHub(elapsed time.Duration) ([]Issue, error) {
	since := time.Now().Add(-elapsed - time.Hour)
	found := make([][]Issue, len(c.Scopes))
	failed := make([]error, len(c.Scopes))
	var reads []func()
	for n, scope := range c.Scopes {
		one := *c
		reads = append(reads, func() { found[n], failed[n] = one.changedIn(scope, since) })
	}
	together(reads...)
	for _, err := range failed {
		if err != nil {
			return nil, err
		}
	}
	return slices.Concat(found...), nil
}

func (c *client) changedIn(repository string, since time.Time) ([]Issue, error) {
	if err := c.selectScope(repository, false); err != nil {
		return nil, err
	}
	var all []Issue
	for at := (issuePosition{page: 1, since: since}); at.scope == 0; {
		if at.page > maxRows/100 {
			return nil, stale
		}
		rows, next, err := c.issueRows(at, "")
		if err != nil {
			return nil, err
		}
		all, at = append(all, rows...), next
	}
	return all, nil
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
	sprint, err := c.sprintColumn()
	p.Partial = err != nil
	seen := map[string]bool{}
	size := 0
pages:
	for n := 0; n < 12 && at.scope < len(c.Scopes) && len(p.Issues) < maxRows; n++ {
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
			if len(p.Issues) >= maxRows || size+len(data) > budget {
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
		path := "/repos/" + c.scope + "/issues?sort=updated&state=all&per_page=100&page=" + strconv.Itoa(at.page)
		if !at.since.IsZero() {
			path += "&since=" + at.since.UTC().Format(time.RFC3339)
		}
		var data []githubIssue
		if err := c.call("GET", path, nil, &data); err != nil {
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
			next = issuePosition{scope: at.scope, page: at.page + 1, since: at.since}
		}
		return rows, next, nil
	}

	found, token, err := c.search("project = "+c.container+" ORDER BY updated DESC", at.token, sprint)
	if err != nil {
		return nil, next, err
	}
	for _, j := range found {
		i, err := c.jira(j, true, sprint)
		if err != nil {
			return nil, next, err
		}
		rows = append(rows, i)
	}
	if token != "" {
		next = issuePosition{scope: at.scope, token: token}
	}
	return rows, next, nil
}

// search asks Jira for one page and returns the token of the next one. The
// caller checks that each row belongs to a selected project.
func (c *client) search(jql, token, sprint string) ([]jiraIssue, string, error) {
	params := url.Values{"jql": {jql}, "maxResults": {"100"}, "fields": {"summary,updated,project,assignee,reporter,status,statuscategorychangedate,issuetype,priority,labels,components"}}
	if sprint != "" {
		params.Set("fields", params.Get("fields")+","+sprint)
	}
	if token != "" {
		params.Set("nextPageToken", token)
	}
	var data struct {
		Issues        []jiraIssue
		NextPageToken string
	}
	if err := c.call("GET", "/rest/api/3/search/jql?"+params.Encode(), nil, &data); err != nil {
		if token != "" && err == invalid {
			// Jira may invalidate a previously accepted continuation.
			return nil, "", stale
		}
		return nil, "", err
	}
	if next := data.NextPageToken; next != "" && (next == token || !visible(next, 8192)) {
		return nil, "", stale
	}
	return data.Issues, data.NextPageToken, nil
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
		path += "?expand=names,schema,renderedFields"
	}
	if err := c.call("GET", path, nil, &j); err != nil {
		return Issue{}, err
	}
	if j.ID != c.issueID || c.issueID != c.issueNumber {
		return Issue{}, denied
	}
	return c.jira(j, false, "")
}

// read also brings the comments, remote web links, and the statuses that the ticket can get.
func (c *client) read() (Issue, error) {
	issue, err := c.issue(true)
	if err != nil {
		return issue, err
	}
	if c.Provider == "jira" {
		var t struct {
			Transitions []struct {
				ID string
				To jiraStatus
			}
		}
		var remoteLinks []struct {
			ID           json.Number
			Relationship string
			Object       struct {
				URL   string
				Title string
			}
		}
		var transErr error
		var commentErr error
		together(
			func() { transErr = c.call("GET", c.path()+"/transitions", nil, &t) },
			func() { commentErr = c.comments(&issue) },
			func() {
				// Remote links are optional; some sites or mocks do not expose them.
				_ = c.call("GET", c.path()+"/remotelink", nil, &remoteLinks)
			},
		)
		if transErr != nil {
			return Issue{}, transErr
		}
		if commentErr != nil {
			return Issue{}, commentErr
		}
		for _, tr := range t.Transitions {
			if number.MatchString(tr.ID) {
				issue.Transitions = append(issue.Transitions, Transition{Option{tr.ID, tr.To.Name}, tr.To.phase()})
			}
		}
		for _, rl := range remoteLinks {
			u := safeWebURL(rl.Object.URL)
			if u == "" {
				continue
			}
			title := strings.TrimSpace(rl.Object.Title)
			if title == "" {
				title = cardLabel(u)
			}
			issue.WebLinks = append(issue.WebLinks, WebLink{
				ID:           rl.ID.String(),
				Title:        title,
				URL:          u,
				Relationship: strings.TrimSpace(rl.Relationship),
			})
		}
		issue.fit()
		return issue, nil
	}
	err = c.comments(&issue)
	return issue, err
}

func (c *client) comments(i *Issue) error {
	type record struct {
		ID               json.Number
		Body             json.RawMessage
		RenderedBody     string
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
		if err := c.call("GET", c.path()+"/comment?maxResults=100&expand=renderedBody", nil, &result); err != nil {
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
	var allDocs []adf
	if c.Provider == "jira" {
		if i.media == nil {
			i.media = newMediaMap(i.Files, i.rendered)
		}
		allDocs = append(allDocs, i.text)
	}
	for _, row := range rows {
		var body string
		var doc adf
		if c.Provider == "jira" {
			if json.Unmarshal(row.Body, &doc) != nil {
				return unavailable
			}
			body = doc.plain()
			i.media.learnHTML(row.RenderedBody)
			allDocs = append(allDocs, doc)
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
		i.Comments = append(i.Comments, Comment{
			ID:       row.ID.String(),
			Revision: row.Updated,
			Author:   row.Author.name(c.Principal),
			Body:     body,
			Own:      row.Author.identity() == c.Principal,
			Edited:   row.Created != row.Updated,
			text:     doc,
		})
	}
	if c.Provider == "jira" {
		c.fillMediaUUIDs(i.media, allDocs...)
		i.Rich = i.text.richWith(i.media)
		i.Editable = i.text.markdown(i.media)
		for idx := range i.Comments {
			i.Comments[idx].Rich = i.Comments[idx].text.richWith(i.media)
			i.Comments[idx].Editable = i.Comments[idx].text.markdown(i.media)
		}
	}
	i.fit()
	return nil
}

// ticketAt finds the ticket that has this address in a chosen project or repository: its account, where it is there,
// and its key or number. It asks nobody.
func ticketAt(raw string, bindings []Binding) (account Binding, scope, name string) {
	u, err := url.Parse(safeWebURL(raw))
	if err != nil || !strings.EqualFold(u.Scheme, "https") {
		return Binding{}, "", ""
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	for _, b := range bindings {
		switch {
		case b.Provider == "jira" && strings.EqualFold(u.Hostname(), b.Host):
			name = jiraKeyFromURL(u)
			scope, _, _ = strings.Cut(name, "-")
		case b.Provider == "github" && strings.EqualFold(u.Hostname(), "github.com") && len(parts) == 4 && parts[2] == "issues" && number.MatchString(parts[3]):
			scope, name = parts[0]+"/"+parts[1], parts[3]
		default:
			continue
		}
		at := slices.IndexFunc(b.Scopes, func(s string) bool { return strings.EqualFold(s, scope) })
		if at >= 0 && !b.Pending && b.Containers[b.Scopes[at]] != "" {
			return b, b.Scopes[at], name
		}
	}
	return Binding{}, "", ""
}

// AccountAt names the account that a request about this address needs.
func AccountAt(raw string, bindings []Binding) string {
	account, _, _ := ticketAt(raw, bindings)
	return account.ID
}

// location is where a ticket is, and what it is called. A person sees that before the rest of it has been read.
type location struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Title string `json:"title"`
}

// locate finds the ticket with this address. The answer is empty if the address leads elsewhere, or if the account has
// no such ticket there.
func (c *client) locate(raw string, bindings []Binding) (location, error) {
	account, scope, name := ticketAt(raw, bindings)
	if scope == "" {
		return location{}, nil
	}
	if err := c.bind(account.ID, bindings); err != nil {
		return location{}, err
	}
	c.scope, c.container = scope, account.Containers[scope]
	found, err := c.named(name)
	if err == denied {
		return location{}, nil
	}
	return found, err
}

// named finds the ticket with this key or number.
func (c *client) named(name string) (location, error) {
	if c.Provider == "github" {
		var g githubIssue
		if err := c.call("GET", "/repos/"+c.scope+"/issues/"+name, nil, &g); err != nil {
			return location{}, err
		}
		i, err := c.github(g, true)
		return location{i.ID, i.Key, i.Title}, err
	}
	var j struct {
		ID, Key string
		Fields  struct {
			Summary string
			Project struct{ ID, Key string }
		}
	}
	if err := c.call("GET", "/rest/api/3/issue/"+name+"?fields=project,summary", nil, &j); err != nil {
		return location{}, err
	}
	// Jira also knows a ticket by the key that it had in an earlier project.
	project := j.Fields.Project
	if !number.MatchString(j.ID) || !slices.Contains(c.Scopes, project.Key) || c.Containers[project.Key] != project.ID {
		return location{}, denied
	}
	return location{strings.Join([]string{c.ID, project.ID, j.ID, j.ID}, "."), j.Key, j.Fields.Summary}, nil
}

func (c *client) validText(title, description string) bool {
	limit := 256
	if c.Provider == "jira" {
		limit = 255
	}
	return strings.TrimSpace(title) != "" && utf8.RuneCountInString(title) <= limit && utf8.RuneCountInString(description) <= 32000
}

func (c *client) mediaResolverFor(issue Issue) mediaResolver {
	return func(fileID string) (string, bool) {
		if !slices.ContainsFunc(issue.Files, func(f File) bool { return f.ID == fileID }) {
			return "", false
		}
		if issue.media != nil && issue.media.uuidOf[fileID] != "" {
			return issue.media.uuidOf[fileID], true
		}
		if uuid := c.mediaUUID(fileID); uuid != "" {
			if issue.media != nil {
				issue.media.uuidOf[fileID] = strings.ToLower(uuid)
			}
			return uuid, true
		}
		return "", false
	}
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
				fields["description"] = issue.text.reviseMarkdown(*in.Description, issue.media, c.mediaResolverFor(issue))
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
		if !slices.ContainsFunc(issue.Transitions, func(t Transition) bool { return t.ID == in.Status }) {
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
			if hasRichMarkdown(in.Body) {
				fields["body"] = markdownToADF(in.Body, c.mediaResolverFor(issue))
			} else {
				fields["body"] = document(in.Body)
			}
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
				fields["body"] = issue.Comments[idx].text.reviseMarkdown(in.Body, issue.media, c.mediaResolverFor(issue))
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
		resolve := func(fileID string) (string, bool) {
			return fileID, slices.ContainsFunc(i.Files, func(f File) bool { return f.ID == fileID })
		}
		return old.reviseMarkdown(text, i.media, resolve).plain()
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
		return slices.ContainsFunc(before.Transitions, func(t Transition) bool { return t.ID == input.Status && t.Name == after.Status })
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
