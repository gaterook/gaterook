package trackers

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// unassigned is a choice of its own. Without one Jira picks the assignee of a new ticket.
const unassigned = "unassigned"

// sprintField ends the type of the custom field that holds the sprints. Its id differs between sites.
const sprintField = ":gh-sprint"

// picks holds the ids of chosen options. An edit names only the fields that it changes.
type picks struct {
	Type       *string   `json:"type,omitempty"`
	Priority   *string   `json:"priority,omitempty"`
	Milestone  *string   `json:"milestone,omitempty"`
	Sprint     *string   `json:"sprint,omitempty"`
	Labels     *[]string `json:"labels,omitempty"`
	Assignees  *[]string `json:"assignees,omitempty"`
	Components *[]string `json:"components,omitempty"`
	Versions   *[]string `json:"versions,omitempty"`
}

func (p picks) empty() bool { return p == picks{} }

func ids(list []Option) []string {
	out := make([]string, 0, len(list))
	for _, o := range list {
		out = append(out, o.ID)
	}
	return out
}

func first(list []string) string {
	if len(list) == 0 {
		return ""
	}
	return list[0]
}

func sprintIDs(list []Sprint) []string {
	out := make([]string, 0, len(list))
	for _, s := range list {
		out = append(out, strconv.FormatInt(s.ID, 10))
	}
	return out
}

// picked returns the values that a ticket has now.
func (f Fields) picked() *picks {
	value := func(list []string) *string { v := first(list); return &v }
	many := func(list []Option) *[]string { v := ids(list); return &v }
	return &picks{
		Type: value(ids(f.Types)), Priority: value(ids(f.Priorities)), Milestone: value(ids(f.Milestones)), Sprint: value(sprintIDs(f.Sprints)),
		Labels: many(f.Labels), Assignees: many(f.Assignees), Components: many(f.Components), Versions: many(f.Versions),
	}
}

// accepts reports whether the tracker offers every chosen value for this ticket.
func (f Fields) accepts(p picks) bool {
	one := func(list []Option, id *string) bool { return id == nil || has(list, *id) }
	many := func(list []Option, ids *[]string) bool { return ids == nil || allowed(list, *ids) }
	return one(f.Types, p.Type) && one(f.Priorities, p.Priority) &&
		(p.Milestone == nil || *p.Milestone == "" || has(f.Milestones, *p.Milestone)) &&
		(p.Sprint == nil || f.sprint != "" && (*p.Sprint == "" || slices.Contains(sprintIDs(f.Sprints), *p.Sprint))) &&
		(p.Labels == nil || f.labelled(*p.Labels)) && many(f.Assignees, p.Assignees) && many(f.Components, p.Components) && many(f.Versions, p.Versions)
}

// holds reports whether a ticket has every value that an edit asked for. The order of a list has no meaning.
func (p picks) holds(now *picks) bool {
	one := func(want, have *string) bool { return want == nil || *want == *have }
	many := func(want, have *[]string) bool {
		return want == nil || slices.Equal(slices.Sorted(slices.Values(*want)), slices.Sorted(slices.Values(*have)))
	}
	return one(p.Type, now.Type) && one(p.Priority, now.Priority) && one(p.Milestone, now.Milestone) && one(p.Sprint, now.Sprint) &&
		many(p.Labels, now.Labels) && many(p.Assignees, now.Assignees) && many(p.Components, now.Components) && many(p.Versions, now.Versions)
}

// together runs reads that do not depend on each other. Each one writes only its own result.
func together(reads ...func()) {
	var group sync.WaitGroup
	for _, read := range reads {
		group.Go(read)
	}
	group.Wait()
}

func with(list, now []Option) []Option {
	for _, o := range now {
		if !has(list, o.ID) {
			list = append(list, o)
		}
	}
	return list
}

// people lists who can take a ticket of this project, with the signed-in account first.
func (c *client) people() []Option {
	list := []Option{{unassigned, "Unassigned"}}
	var users []person
	if c.call("GET", "/rest/api/3/user/assignable/search?project="+c.scope+"&maxResults=100", nil, &users) == nil {
		for _, u := range users {
			o := Option{u.AccountID, u.DisplayName}
			if u.AccountID == c.Principal {
				list = slices.Insert(list, 0, o)
			} else {
				list = append(list, o)
			}
		}
	}
	return list
}

// sprints lists the open sprints on the boards of the project. A nil list means that
// Jira does not show them to this account, for instance without Jira Software.
func (c *client) sprints() []Sprint {
	var boards struct {
		Values []struct {
			ID   json.Number
			Type string
		}
	}
	if c.call("GET", "/rest/agile/1.0/board?maxResults=50&projectKeyOrId="+c.container, nil, &boards) != nil {
		return nil
	}
	pages := make([][]Sprint, len(boards.Values))
	var reads []func()
	for i, board := range boards.Values {
		// A kanban board has no sprints. A project rarely has this many boards that do.
		if board.Type == "kanban" || !number.MatchString(board.ID.String()) || len(reads) == 10 {
			continue
		}
		reads = append(reads, func() {
			var page struct{ Values []Sprint }
			if c.call("GET", "/rest/agile/1.0/board/"+board.ID.String()+"/sprint?maxResults=50&state=active,future", nil, &page) == nil {
				pages[i] = page.Values
			}
		})
	}
	together(reads...)
	list := []Sprint{}
	for _, s := range slices.Concat(pages...) {
		if s.ID > 0 && s.open() && !slices.ContainsFunc(list, func(o Sprint) bool { return o.ID == s.ID }) {
			list = append(list, s)
		}
	}
	slices.SortStableFunc(list, func(a, b Sprint) int { return strings.Compare(a.State, b.State) })
	return list
}

// open reports whether a ticket can be in the sprint now. Jira also names the closed ones it was in.
func (s Sprint) open() bool { return s.State == "active" || s.State == "future" }

// editable returns the values that the tracker offers for a ticket, always with those it
// has now. An edit asks only for the fields that it changes.
func (c *client) editable(issue Issue, only *picks) (Fields, error) {
	now := issue.now
	if c.Provider == "github" {
		f, err := c.fields(true)
		f.Labels, f.Assignees, f.Milestones = with(f.Labels, now.Labels), with(f.Assignees, now.Assignees), with(f.Milestones, now.Milestones)
		return f, err
	}
	var meta struct {
		Fields map[string]struct {
			Schema        struct{ Custom string }
			AllowedValues json.RawMessage
		}
	}
	var people, labels []Option
	var sprints []Sprint
	var err error
	together(
		func() { err = c.call("GET", c.path()+"/editmeta", nil, &meta) },
		func() {
			if only == nil || only.Assignees != nil {
				people = c.people()
			}
		},
		func() {
			if only == nil || only.Sprint != nil {
				sprints = c.sprints()
			}
		},
		func() {
			if only == nil {
				labels = c.labels()
			}
		},
	)
	if err != nil {
		return Fields{}, err
	}
	// A field that is not on the edit screen offers nothing, so an edit cannot set it.
	options := func(key string, now []Option) []Option {
		field, found := meta.Fields[key]
		var list []Option
		if !found || json.Unmarshal(field.AllowedValues, &list) != nil {
			return nil
		}
		return with(list, now)
	}
	f := Fields{
		Me: c.Principal, Types: options("issuetype", now.Types), Priorities: options("priority", now.Priorities),
		Components: options("components", now.Components), Versions: options("fixVersions", now.Versions),
	}
	if _, found := meta.Fields["assignee"]; found && people != nil {
		f.Assignees = with(people, now.Assignees)
	}
	if _, f.NewLabels = meta.Fields["labels"]; f.NewLabels {
		f.Labels = with(labels, now.Labels)
	}
	for key, field := range meta.Fields {
		if strings.HasSuffix(field.Schema.Custom, sprintField) && customField(key) && sprints != nil {
			f.sprint, f.Sprints = key, sprints
			for _, s := range now.Sprints {
				if !slices.Contains(sprintIDs(sprints), strconv.FormatInt(s.ID, 10)) {
					f.Sprints = append(f.Sprints, s)
				}
			}
		}
	}
	return f, nil
}

// current answers what the form of a ticket needs to change it.
func (c *client) current(id string, bindings []Binding) (Fields, error) {
	if err := c.resolve(id, bindings); err != nil {
		return Fields{}, err
	}
	issue, err := c.issue(true)
	if err != nil {
		return Fields{}, err
	}
	f, err := c.editable(issue, nil)
	f.Current, f.Revision = issue.now.picked(), issue.Revision
	return f, err
}

func customField(key string) bool {
	id, custom := strings.CutPrefix(key, "customfield_")
	return custom && number.MatchString(id)
}

func ref(id string) map[string]string { return map[string]string{"id": id} }

func refs(ids []string) []map[string]string {
	out := make([]map[string]string, 0, len(ids))
	for _, id := range ids {
		out = append(out, ref(id))
	}
	return out
}

// assignee is the value of Jira's field. A ticket has one person or nobody.
func assignee(ids []string) (any, error) {
	if len(ids) != 1 {
		return nil, invalid
	}
	if ids[0] == unassigned {
		return nil, nil
	}
	return map[string]string{"accountId": ids[0]}, nil
}

// numbered turns an optional id into the number that both trackers expect. An empty id clears the field.
func numbered(id string) (any, error) {
	if id == "" {
		return nil, nil
	}
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil || n <= 0 {
		return nil, invalid
	}
	return n, nil
}

// fill adds the chosen values to an edit. They were checked against what the tracker offers.
func (c *client) fill(fields map[string]any, p picks, sprint string) error {
	var err error
	if c.Provider == "github" {
		if p.Labels != nil {
			fields["labels"] = *p.Labels
		}
		if p.Assignees != nil {
			fields["assignees"] = *p.Assignees
		}
		if p.Milestone != nil {
			fields["milestone"], err = numbered(*p.Milestone)
		}
		return err
	}
	if p.Type != nil {
		fields["issuetype"] = ref(*p.Type)
	}
	if p.Priority != nil {
		fields["priority"] = ref(*p.Priority)
	}
	if p.Labels != nil {
		fields["labels"] = *p.Labels
	}
	if p.Components != nil {
		fields["components"] = refs(*p.Components)
	}
	if p.Versions != nil {
		fields["fixVersions"] = refs(*p.Versions)
	}
	if p.Sprint != nil {
		if fields[sprint], err = numbered(*p.Sprint); err != nil {
			return err
		}
	}
	if p.Assignees != nil {
		fields["assignee"], err = assignee(*p.Assignees)
	}
	return err
}
