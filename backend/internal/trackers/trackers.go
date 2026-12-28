// Package trackers owns direct, account-bound Jira Cloud and GitHub Issues access.
// Nothing in this package uses the service connector, IDE or task tool channels.
package trackers

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"io"
	"iter"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

var (
	invalid      = errors.New("INVALID_INPUT")
	denied       = errors.New("DENIED")
	inUse        = errors.New("IN_USE")
	otherAccount = errors.New("OTHER_ACCOUNT")
	stale        = errors.New("STALE")
	unavailable  = errors.New("UNAVAILABLE")
	unknown      = errors.New("OUTCOME_UNKNOWN")
	refused      = errors.New("REFUSED")
	authRequired = errors.New("AUTH_REQUIRED")
	site         = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\\.atlassian\\.net$")
	repo         = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}$")
	project      = regexp.MustCompile("^[A-Z][A-Z0-9_]{1,63}$")
	number       = regexp.MustCompile("^[1-9][0-9]{0,19}$")
)

type Account struct {
	ID         string            `json:"id"`
	Provider   string            `json:"provider"`
	Method     string            `json:"method,omitempty"`
	Host       string            `json:"host"`
	Account    string            `json:"account"`
	Checked    time.Time         `json:"checked"`
	Scopes     []string          `json:"scopes"`
	ScopeNames map[string]string `json:"scopeNames,omitempty"`
	Pending    bool              `json:"pending"`
	Truncated  bool              `json:"truncated,omitempty"`
	// Replaces is the connected account that a pending one takes the place of.
	Replaces string `json:"replaces,omitempty"`
}

// Binding is private to the encrypted profile. Only Account and Person can cross the UI boundary.
type Binding struct {
	Imported bool
	Account
	Principal, Email, Token string
	// Address is what the site calls the e-mail address of the account. It takes no part in a request.
	Address               string
	CloudID, RefreshToken string
	ExpiresAt             time.Time
	JiraWriteGranted      bool
	Containers            map[string]string
}

type Result struct {
	Bindings []Binding `json:"-"`
	View     any
}

// accountView is an account with what this process knows about it for now.
type accountView struct {
	Account
	// Limited is when the provider accepts requests again.
	Limited time.Time `json:"limited,omitzero"`
}

// Choices are the projects that an account can open.
type Choices struct {
	Scopes     []string          `json:"scopes"`
	ScopeNames map[string]string `json:"scopeNames,omitempty"`
	Truncated  bool              `json:"truncated,omitempty"`
}

// LinkedIssue is a related Jira work item (parent, subtask, or issue link).
type LinkedIssue struct {
	ID           string `json:"id,omitempty"`
	Key          string `json:"key"`
	Title        string `json:"title,omitempty"`
	Status       string `json:"status,omitempty"`
	Phase        string `json:"phase,omitempty"`
	Type         string `json:"type,omitempty"`
	Relationship string `json:"relationship,omitempty"`
	URL          string `json:"url,omitempty"`
}

// WebLink is a Jira remote/web link attached to a ticket.
type WebLink struct {
	ID           string `json:"id,omitempty"`
	Title        string `json:"title"`
	URL          string `json:"url"`
	Relationship string `json:"relationship,omitempty"`
}

type Issue struct {
	ID          string       `json:"id"`
	Revision    string       `json:"revision"`
	Source      string       `json:"source"`
	Scope       string       `json:"scope"`
	Project     string       `json:"project,omitempty"`
	Due         string       `json:"due,omitempty"`
	Points      string       `json:"points,omitempty"`
	Components  []string     `json:"components,omitempty"`
	FixVersions []string     `json:"fixVersions,omitempty"`
	Milestone   string       `json:"milestone,omitempty"`
	Key         string       `json:"key"`
	Title       string       `json:"title"`
	Description string       `json:"description,omitempty"`
	Editable    string       `json:"editable,omitempty"`
	Status      string       `json:"status"`
	Phase       string       `json:"phase"`
	Priority    string       `json:"priority,omitempty"`
	Type        string       `json:"type"`
	Assignees   []string     `json:"assignees,omitempty"`
	Reporter    string       `json:"reporter,omitempty"`
	Labels      []string     `json:"labels,omitempty"`
	Sprints     []Sprint     `json:"sprints,omitempty"`
	Comments    []Comment    `json:"comments,omitempty"`
	Transitions []Transition `json:"transitions,omitempty"`
	Incomplete  bool         `json:"incomplete,omitempty"`
	// Moved is when the phase changed last, where the tracker says so.
	Moved string `json:"moved,omitempty"`
	// Files are the attachments. Only Jira has them apart from the text.
	Files []File `json:"files,omitempty"`
	// Rich is the description of a Jira ticket with its formatting, when its lines do not show it.
	Rich       []token       `json:"rich,omitempty"`
	Parent     *LinkedIssue  `json:"parent,omitempty"`
	Subtasks   []LinkedIssue `json:"subtasks,omitempty"`
	IssueLinks []LinkedIssue `json:"issueLinks,omitempty"`
	WebLinks   []WebLink     `json:"webLinks,omitempty"`
	// now holds the options that the ticket has. Names cannot tell two people apart.
	now Fields
	// text is the description with its formatting. Only Jira has one that differs from the text.
	text     adf
	rendered string
	media    *mediaMap
}

type Page struct {
	Issues  []Issue `json:"issues"`
	Partial bool    `json:"partial"`
	Next    string  `json:"next,omitempty"`
}

type Sprint struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	State     string `json:"state"`
	StartDate string `json:"startDate"`
	EndDate   string `json:"endDate"`
}

type Comment struct {
	ID       string  `json:"id"`
	Revision string  `json:"revision"`
	Author   string  `json:"author"`
	Body     string  `json:"body"`
	Editable string  `json:"editable,omitempty"`
	Own      bool    `json:"own"`
	Edited   bool    `json:"edited"`
	Rich     []token `json:"rich,omitempty"`
	text     adf
}

type Option struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Transition is a status that a ticket can get. Its phase is "todo", "active" or
// "done", like that of a ticket which has the status.
type Transition struct {
	Option
	Phase string `json:"phase"`
}

type Fields struct {
	Types      []Option `json:"types,omitempty"`
	Priorities []Option `json:"priorities,omitempty"`
	Assignees  []Option `json:"assignees,omitempty"`
	Labels     []Option `json:"labels,omitempty"`
	// NewLabels says that a ticket also takes a label that nobody has used yet.
	NewLabels  bool     `json:"newLabels,omitempty"`
	Milestones []Option `json:"milestones,omitempty"`
	Components []Option `json:"components,omitempty"`
	Versions   []Option `json:"versions,omitempty"`
	// Sprints is null where the tracker has none to offer, and empty while none is open.
	Sprints []Sprint `json:"sprints"`
	// Me is the signed-in account among the assignees.
	Me string `json:"me,omitempty"`
	// A ticket that exists also has its current values, read together with the options.
	Current  *picks `json:"current,omitempty"`
	Revision string `json:"revision,omitempty"`
	// sprint is the custom field that takes the sprint of this ticket.
	sprint string
}

type create struct {
	ID                                      string
	Scope, Title, Description               string
	Type, Priority, Milestone, Sprint       string
	Labels, Assignees, Components, Versions []string
}

type change struct {
	ID, Revision                           string
	Title, Description                     *string
	Status, Comment, CommentRevision, Body string
	picks
}

type client struct {
	collectNames bool
	jiraWrite    bool
	ctx          context.Context
	transport    http.RoundTripper
	Binding
	scope, container, issueID, issueNumber string
	// How the selected GitHub repository merges a pull request.
	mergeMethod string
	// pushes is false when GitHub says that the account cannot push there.
	pushes bool
	// copies finds the GitHub CLI. Without it only connected accounts count.
	copies func(context.Context) iter.Seq[*github.CLI]
	memory *memory
	// A client that only reads can rely on a recent check of the same grant.
	readOnly bool
	grant    string
}

func Mutates(method string) bool {
	switch method {
	case "integration.begin", "integration.result", "integration.disconnect", "issue.create", "issue.edit", "issue.transition", "comment.create", "comment.edit":
		return true
	}
	return false
}

// Disable environment proxies, cookies, redirects and alternate trust origins.
var direct = &http.Transport{MaxConnsPerHost: 4, IdleConnTimeout: time.Minute, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 15 * time.Second}

func Execute(ctx context.Context, method string, input json.RawMessage, bindings []Binding) (Result, error) {
	c := live(ctx)
	c.readOnly = !Mutates(method)
	return c.execute(method, input, bindings)
}

func Read(ctx context.Context, bindings []Binding, id string) (Issue, error) {
	c := live(ctx)
	c.readOnly = true
	if err := c.resolve(id, bindings); err != nil {
		return Issue{}, err
	}
	return c.issue(false)
}

func decode(raw json.RawMessage, out any) error {
	if len(raw) == 0 || raw[0] != '{' || ipc.Decode(raw, out) != nil {
		return invalid
	}
	return nil
}

// Each method accepts only its own fields. In particular, an issue read never
// doubles as an edit, and an existing comment needs its own compare revision.
func decodeChange(method string, raw json.RawMessage) (change, error) {
	var c change
	switch method {
	case "issue.get":
		var p struct{ ID string }
		if decode(raw, &p) != nil {
			return c, invalid
		}
		c.ID = p.ID
	case "issue.edit":
		var p struct {
			ID, Revision, Title string
			Description         *string
			picks
		}
		if decode(raw, &p) != nil || p.Title == "" {
			return c, invalid
		}
		c.ID, c.Revision, c.Title, c.Description, c.picks = p.ID, p.Revision, &p.Title, p.Description, p.picks
	case "issue.transition":
		var p struct{ ID, Revision, Status string }
		if decode(raw, &p) != nil || p.Status == "" {
			return c, invalid
		}
		c.ID, c.Revision, c.Status = p.ID, p.Revision, p.Status
	case "comment.create":
		var p struct{ ID, Revision, Body string }
		if decode(raw, &p) != nil {
			return c, invalid
		}
		c.ID, c.Revision, c.Body = p.ID, p.Revision, p.Body
	case "comment.edit":
		var p struct{ ID, Revision, Comment, CommentRevision, Body string }
		if decode(raw, &p) != nil || !number.MatchString(p.Comment) || p.CommentRevision == "" {
			return c, invalid
		}
		c.ID, c.Revision, c.Comment, c.CommentRevision, c.Body = p.ID, p.Revision, p.Comment, p.CommentRevision, p.Body
	default:
		return c, invalid
	}
	if method != "issue.get" && c.Revision == "" {
		return c, invalid
	}
	return c, nil
}

func (c *client) execute(method string, raw json.RawMessage, bindings []Binding) (Result, error) {
	var key struct{ ID string }
	var action struct {
		ID     string
		Scopes []string
	}
	var cr create
	var ch change
	var empty struct{}
	var err error
	switch method {
	case "integration.status":
		err = decode(raw, &empty)
	case "integration.begin":
		// The ID names the connected account that gets a new token. Without it, the person adds an account.
		var input struct{ ID, Provider, Host, Scope, Email, Token string }
		if decode(raw, &input) != nil {
			return Result{}, invalid
		}
		c.Binding = Binding{Account: Account{ID: rand.Text(), Provider: input.Provider, Method: "token", Host: input.Host, Pending: true}, Email: input.Email, Token: input.Token, Containers: map[string]string{}}
		// A person names the repositories, but chooses from the projects that a Jira token opens.
		if c.takesProjects() {
			if input.Scope != "" {
				return Result{}, invalid
			}
		} else {
			for part := range strings.SplitSeq(input.Scope, ",") {
				scope := strings.ToLower(strings.TrimSpace(part))
				if !validScope(c.Provider, scope) || slices.Contains(c.Scopes, scope) || len(c.Scopes) >= 20 {
					return Result{}, invalid
				}
				c.Scopes = append(c.Scopes, scope)
			}
		}
		if err = c.verify(); err != nil {
			return Result{}, err
		}
		if c.Replaces, err = replaces(bindings, c.Binding, input.ID); err != nil {
			return Result{}, err
		}
		if c.takesProjects() {
			if err = c.discoverScopes(maxChoices); err != nil {
				return Result{}, err
			}
			if len(c.Scopes) == 0 {
				return Result{}, denied
			}
		} else {
			for _, scope := range c.Scopes {
				if err = c.selectScope(scope, true); err != nil {
					return Result{}, err
				}
			}
		}
		bindings = slices.DeleteFunc(slices.Clone(bindings), func(b Binding) bool { return b.Provider == c.Provider && b.Pending })
		bindings = append(bindings, c.Binding)
	case "integration.scopes":
		if decode(raw, &key) != nil {
			return Result{}, invalid
		}
		if !slices.ContainsFunc(bindings, func(b Binding) bool { return b.ID == key.ID && b.takesProjects() }) {
			return Result{}, denied
		}
		if err = c.bind(key.ID, bindings); err != nil {
			return Result{}, err
		}
		// These are choices only. Each selected one is checked when the person confirms it.
		c.Scopes = []string{}
		if err = c.discoverScopes(maxChoices); err != nil {
			return Result{}, err
		}
		return Result{bindings, Choices{c.Scopes, c.ScopeNames, c.Truncated}}, nil
	case "integration.result", "integration.disconnect":
		if method == "integration.disconnect" {
			if decode(raw, &key) != nil {
				return Result{}, invalid
			}
			action.ID = key.ID
		} else if decode(raw, &action) != nil {
			return Result{}, invalid
		}
		idx := slices.IndexFunc(bindings, func(b Binding) bool { return b.ID == action.ID })
		if idx < 0 {
			return Result{}, denied
		}
		c.Binding = bindings[idx]
		bindings = slices.Clone(bindings)
		if method == "integration.disconnect" {
			bindings = slices.DeleteFunc(bindings, func(b Binding) bool {
				return b.ID == c.ID || b.Pending && (b.Replaces == c.ID ||
					c.Pending && c.Method == "signin" && b.Method == "signin" && b.Provider == c.Provider)
			})
		} else {
			if c.Imported {
				return Result{}, denied
			}
			if !c.reviewCurrent() {
				return Result{}, expired
			}
			if len(action.Scopes) == 0 || len(action.Scopes) > 20 {
				return Result{}, invalid
			}
			for i, s := range action.Scopes {
				if !c.takesProjects() && !slices.Contains(c.Scopes, s) || slices.Contains(action.Scopes[:i], s) {
					return Result{}, denied
				}
			}
			if err = c.verify(); err != nil {
				return Result{}, err
			}
			reviewed := c.Binding
			c.Scopes, c.Containers = action.Scopes, map[string]string{}
			c.collectNames, c.ScopeNames = true, map[string]string{}
			for _, s := range action.Scopes {
				// A project that was in the list must still be the same one.
				listed := slices.Contains(reviewed.Scopes, s)
				if listed {
					c.Containers[s] = reviewed.Containers[s]
				}
				if err = c.selectScope(s, !listed); err != nil {
					return Result{}, err
				}
			}
			if !bindings[idx].reviewCurrent() {
				return Result{}, expired
			}
			if c.Pending {
				old, err := replaces(bindings, c.Binding, c.Replaces)
				if err != nil {
					return Result{}, err
				}
				// Tasks and chats name the account by its ID, so a new token keeps it.
				if old != "" {
					c.ID = old
				}
			}
			if slices.ContainsFunc(bindings, func(b Binding) bool { return b.ID != c.ID && !b.Pending && b.shares(c.Binding) }) {
				return Result{}, inUse
			}
			c.Truncated, c.Pending, c.Replaces = false, false, ""
			bindings = slices.DeleteFunc(bindings, func(b Binding) bool { return b.Provider == c.Provider && b.Pending && !b.Imported })
			if at := slices.IndexFunc(bindings, func(b Binding) bool { return b.ID == c.ID }); at >= 0 {
				bindings[at] = c.Binding
			} else {
				bindings = append(bindings, c.Binding)
			}
		}
	case "issue.resolve":
		var req struct{ URL string }
		if decode(raw, &req) != nil || req.URL == "" {
			return Result{}, invalid
		}
		view, e := c.locate(req.URL, bindings)
		return Result{bindings, view}, e
	case "issue.list":
		var list struct{ ID, Cursor, Since string }
		if decode(raw, &list) != nil || len(list.Cursor) > 64 || list.Cursor != "" && list.Since != "" {
			return Result{}, invalid
		}
		var since time.Time
		if list.Since != "" {
			if since, err = time.Parse(time.RFC3339, list.Since); err != nil {
				return Result{}, invalid
			}
		}
		if err = c.bind(list.ID, bindings); err != nil {
			return Result{}, err
		}
		if list.Since != "" {
			view, e := c.changes(since)
			return Result{bindings, view}, e
		}
		view, e := c.list(list.Cursor)
		return Result{bindings, view}, e
	case "issue.create", "issue.fields":
		if method == "issue.fields" {
			var req struct{ ID, Scope string }
			if decode(raw, &req) != nil {
				return Result{}, invalid
			}
			if _, ticket := issueParts(req.ID); ticket && req.Scope == "" {
				view, e := c.current(req.ID, bindings)
				return Result{bindings, view}, e
			}
			cr.ID = req.ID
			cr.Scope = req.Scope
		} else if decode(raw, &cr) != nil {
			return Result{}, invalid
		}
		if err = c.bind(cr.ID, bindings); err != nil {
			return Result{}, err
		}
		if err = c.selectScope(cr.Scope, false); err != nil {
			return Result{}, err
		}
		fields, e := c.fields(method == "issue.fields")
		if e != nil {
			return Result{}, e
		}
		if method == "issue.fields" {
			return Result{bindings, fields}, nil
		}
		if !c.validText(cr.Title, cr.Description) || !fields.valid(cr) {
			return Result{}, invalid
		}
		view, e := c.create(cr)
		return Result{bindings, view}, e
	case "issue.get", "issue.edit", "issue.transition", "comment.create", "comment.edit":
		if ch, err = decodeChange(method, raw); err != nil {
			return Result{}, invalid
		}
		if err = c.resolve(ch.ID, bindings); err != nil {
			return Result{}, err
		}
		issue, e := c.read()
		if e != nil {
			return Result{}, e
		}
		if method == "issue.get" {
			return Result{bindings, issue}, nil
		}
		if issue.Revision != ch.Revision {
			return Result{}, stale
		}
		var fields Fields
		if !ch.picks.empty() {
			if fields, err = c.editable(issue, &ch.picks); err != nil {
				return Result{}, err
			}
			if !fields.accepts(ch.picks) {
				return Result{}, invalid
			}
		}
		if err = c.change(method, ch, issue, fields.sprint); err != nil {
			return Result{}, err
		}
		view, e := c.read()
		if e != nil || !confirmed(method, ch, issue, view) {
			return Result{}, unknown
		}
		return Result{bindings, view}, nil
	default:
		return Result{}, invalid
	}
	if err != nil {
		return Result{}, err
	}
	views := make([]accountView, 0, len(bindings))
	for _, b := range bindings {
		if !b.Pending || b.reviewCurrent() {
			views = append(views, accountView{b.Account, c.memory.pausedUntil(b)})
		}
	}
	return Result{bindings, views}, nil
}

func (b Binding) reviewCurrent() bool {
	age := time.Since(b.Checked)
	return (!b.Pending || age >= 0 && age <= 5*time.Minute) &&
		(b.ExpiresAt.IsZero() || time.Now().Before(b.ExpiresAt))
}

// takesProjects reports whether a person can choose any project of the account. A Jira token lists its projects
// at any time. Every other account keeps to what the person reviewed when they connected it.
func (b Binding) takesProjects() bool {
	return b.Provider == "jira" && b.Method == "token" && !b.Imported
}

func validScope(provider, s string) bool {
	return provider == "jira" && project.MatchString(s) || provider == "github" && repo.MatchString(s) && !strings.HasSuffix(s, "/.") && !strings.HasSuffix(s, "/..")
}

func (c *client) bind(id string, bindings []Binding) error {
	for _, b := range bindings {
		if b.ID == id && !b.Pending && b.Principal != "" {
			c.Binding, c.grant = b, b.fingerprint()
			if c.readOnly && c.memory.trusts(c.grant, "") {
				return nil
			}
			if err := c.verify(); err != nil {
				return err
			}
			// A read rechecks identity but does not replace the stored grant.
			c.Checked = b.Checked
			c.memory.trust(c.grant, "")
			return nil
		}
	}
	return denied
}

func issueParts(id string) ([]string, bool) {
	parts := strings.Split(id, ".")
	return parts, len(parts) == 4 && number.MatchString(parts[1]) && number.MatchString(parts[2]) && number.MatchString(parts[3])
}

// Listed reports whether an identifier names an issue in a configured scope.
// It reads no issue. A request still has to verify the account's access.
func Listed(bindings []Binding, id string) bool {
	parts, ok := issueParts(id)
	return ok && slices.ContainsFunc(bindings, func(b Binding) bool {
		return b.ID == parts[0] && !b.Pending && slices.ContainsFunc(b.Scopes, func(scope string) bool {
			return b.Containers[scope] == parts[1]
		})
	})
}

func (c *client) resolve(id string, bindings []Binding) error {
	parts, ok := issueParts(id)
	if !ok {
		return invalid
	}
	if err := c.bind(parts[0], bindings); err != nil {
		return err
	}
	c.issueID = parts[2]
	c.issueNumber = parts[3]
	for _, s := range c.Scopes {
		if c.Containers[s] == parts[1] {
			return c.selectScope(s, false)
		}
	}
	return denied
}

// maxReply is the largest answer that GateRook reads.
const maxReply = 8 << 20

func (c *client) call(method, path string, in, out any) error {
	if in == nil {
		return c.exchange(method, path, nil, out)
	}
	encoded, err := json.Marshal(in)
	if err != nil {
		return invalid
	}
	return c.exchange(method, path, &payload{bytes.NewReader(encoded), "application/json", int64(len(encoded))}, out)
}

// exchange sends one request. The answer is JSON, unless out takes its bytes.
func (c *client) exchange(method, path string, body *payload, out any) error {
	if c.ctx.Err() != nil {
		return errors.New("CANCELLED")
	}
	if method != http.MethodGet && c.readOnly {
		return denied
	}
	if !c.memory.pausedUntil(c.Binding).IsZero() {
		return rateLimited
	}
	host := "api.github.com"
	if c.Method == "signin" {
		if err := c.signInCredential(); err != nil {
			return err
		}
		if c.Pending && method != http.MethodGet {
			return denied
		}
		if !c.ExpiresAt.IsZero() && !time.Now().Before(c.ExpiresAt) {
			return expired
		}
		if c.Provider == "jira" {
			host = "api.atlassian.com"
			if path != resourcesPath || method != http.MethodGet {
				if !cloudID.MatchString(c.CloudID) || !site.MatchString(c.Host) ||
					!strings.HasPrefix(path, "/rest/") || method != http.MethodGet && !c.jiraWrite {
					return denied
				}
				path = "/ex/jira/" + c.CloudID + path
			}
		}
	} else if c.Provider == "jira" {
		host = c.Host
	}
	var content io.Reader
	if body != nil {
		content = body.Reader
	}
	req, err := http.NewRequestWithContext(c.ctx, method, "https://"+host+path, content)
	if err != nil {
		return invalid
	}
	switch {
	case c.Method == byCLI:
		// The GitHub CLI adds its own sign-in.
	case c.Provider == "jira" && c.Method != "signin":
		req.SetBasicAuth(c.Email, c.Token)
	default:
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	raw, bytewise := out.(*[]byte)
	if !bytewise {
		req.Header.Set("Accept", "application/json")
	}
	if body != nil {
		req.ContentLength = body.size
		req.Header.Set("Content-Type", body.kind)
		if strings.HasPrefix(body.kind, "multipart/") {
			// Jira takes a form only from somebody who says that no web page has sent it.
			req.Header.Set("X-Atlassian-Token", "no-check")
		}
	}
	h := http.Client{Transport: c.transport, Timeout: body.patience(), CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	failure := unavailable
	if method != "GET" {
		failure = unknown
	}
	res, err := h.Do(req)
	if errors.Is(err, github.SignedOut) {
		return github.SignedOut
	}
	if err != nil {
		if method == "GET" {
			return contextFailure(c.ctx, failure)
		}
		return failure
	}
	defer res.Body.Close()
	if wait, limited := refusal(c.Provider, res); limited {
		// Jira also limits the changes of a single ticket. That says nothing about the other requests.
		if method == http.MethodGet {
			c.memory.pause(c.Binding, wait)
		}
		return rateLimited
	}
	// A change is read back, so what became of it does not depend on this.
	if res.StatusCode == http.StatusUnauthorized || method == http.MethodGet && stranger(res) {
		c.memory.distrust(c.grant)
		switch c.Method {
		case "signin":
			return denied
		case byCLI:
			return github.SignedOut
		}
		return authRequired
	}
	switch res.StatusCode {
	case 301, 302, 303, 307, 308, 403, 404, 410:
		c.memory.distrust(c.grant)
		return denied
	case 409, 412:
		return stale
	case 400, 422:
		return invalid
	case 405:
		return refused
	case 413:
		return tooLarge
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return failure
	}
	if out == nil {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxReply))
	if err != nil || len(data) == maxReply {
		return failure
	}
	if bytewise {
		*raw = data
		return nil
	}
	if (c.Method == "signin" || c.Method == byCLI) && !jsontext.Value(data).IsValid() || json.Unmarshal(data, out) != nil {
		return failure
	}
	return nil
}

// stranger reports whether Jira answered as to somebody who is not signed in.
// It does that when it does not accept a token any more: a search succeeds and
// finds nothing, and a ticket does not exist. Only this header tells the truth.
func stranger(res *http.Response) bool {
	return slices.ContainsFunc(res.Header.Values("X-Seraph-LoginReason"), func(reason string) bool {
		return strings.Contains(reason, "AUTHENTICATED_FAILED") || strings.Contains(reason, "AUTHENTICATION_DENIED")
	})
}

func (c *client) verify() error {
	if c.Method == "signin" {
		if c.Principal == "" || len(c.Scopes) == 0 || !c.Pending && len(c.Scopes) > 20 || len(c.Containers) != len(c.Scopes) {
			return denied
		}
		if err := c.signInCredential(); err != nil {
			return err
		}
		if c.Provider == "jira" {
			if err := c.verifySite(); err != nil {
				return err
			}
		}
		return c.verifyAccount()
	}
	if c.Method != "" && c.Method != "token" || c.CloudID != "" || c.RefreshToken != "" || !c.ExpiresAt.IsZero() || c.JiraWriteGranted ||
		len(c.Token) == 0 || len(c.Token) > 8192 || strings.ContainsAny(c.Token, " \r\n\t") {
		return invalid
	}
	switch c.Provider {
	case "github":
		if c.Host != "github.com" || c.Email != "" {
			return invalid
		}
	case "jira":
		if !site.MatchString(c.Host) || strings.ContainsAny(c.Email, ": \r\n\t") || !strings.Contains(c.Email, "@") {
			return invalid
		}
	default:
		return invalid
	}
	return c.verifyAccount()
}

func (c *client) verifyAccount() error {
	var me struct {
		person
		EmailAddress string
	}
	path := "/user"
	if c.Provider == "jira" {
		path = "/rest/api/3/myself"
	}
	if err := c.call("GET", path, nil, &me); err != nil {
		return err
	}
	id := me.identity()
	if id == "" || (c.Principal != "" && c.Principal != id) {
		return denied
	}
	if (c.Method == "signin" || c.Method == byCLI) && (!c.safeLabel(me.name("")) ||
		c.Provider == "github" && (me.AccountID != "" || !number.MatchString(id) || me.name("") != me.Login) ||
		c.Provider == "jira" && !visible(me.AccountID, 256)) {
		return denied
	}
	c.Principal = id
	c.Account.Account = me.name("")
	c.Address = ""
	if c.Provider == "jira" && c.safeAddress(me.EmailAddress) {
		c.Address = me.EmailAddress
	}
	c.Checked = time.Now().UTC()
	return nil
}

func (c *client) selectScope(scope string, initial bool) error {
	if !validScope(c.Provider, scope) || !slices.Contains(c.Scopes, scope) {
		return denied
	}
	if c.readOnly && !initial && c.memory.trusts(c.grant, scope) {
		c.scope, c.container, c.mergeMethod = scope, c.Containers[scope], ""
		return nil
	}
	path := "/repos/" + scope
	if c.Provider == "jira" {
		path = "/rest/api/3/project/" + scope
	}
	var target struct {
		ID        json.Number
		FullName  string `json:"full_name"`
		Key, Name string
		// GitHub leaves these out for an account that cannot merge.
		Merge  *bool `json:"allow_merge_commit"`
		Squash *bool `json:"allow_squash_merge"`
		Rebase *bool `json:"allow_rebase_merge"`

		Permissions struct{ Push *bool }
	}
	if err := c.call("GET", path, nil, &target); err != nil {
		return err
	}
	id := target.ID.String()
	if !number.MatchString(id) || c.Provider == "jira" && target.Key != scope || c.Provider == "github" && !strings.EqualFold(target.FullName, scope) {
		return denied
	}
	if initial {
		c.Containers[scope] = id
	} else if c.Containers[scope] != id {
		return denied
	}
	c.memory.trust(c.grant, scope)
	if c.collectNames && c.Provider == "jira" && c.safeLabel(target.Name) {
		// A display label must never participate in authorization or request paths.
		c.ScopeNames[scope] = target.Name
	}
	c.scope, c.container, c.mergeMethod, c.pushes = scope, id, "", target.Permissions.Push == nil || *target.Permissions.Push
	if c.Provider == "github" {
		allowed := func(v *bool) bool { return v != nil && *v }
		switch {
		case target.Merge == nil || *target.Merge:
			c.mergeMethod = "merge"
		case allowed(target.Squash):
			c.mergeMethod = "squash"
		case allowed(target.Rebase):
			c.mergeMethod = "rebase"
		}
	}
	return nil
}
