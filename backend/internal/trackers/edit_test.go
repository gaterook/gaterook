package trackers

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

func TestDescriptionKeepsLists(t *testing.T) {
	round := func(text string) string {
		data, err := json.Marshal(document(text))
		if err != nil {
			t.Fatal(err)
		}
		var doc adf
		if err = json.Unmarshal(data, &doc); err != nil {
			t.Fatal(err)
		}
		return doc.plain()
	}
	for _, text := range []string{
		"", "\n", "plain", "first\nsecond\n", "- a\n- b", "- a\n\n- b\nafter", "- a\n  - b\n    more\n  - c\n- d",
		"1. a\n2. b\n9. c\n9. d", "10. a\n    - b\n11. c", "- - a\n-  b\n- ", "- [ ] a\n- [x] b", "1.a\n0. b\n- a\n1. b\n- c", "- a\n  \n   b",
	} {
		if got := round(text); got != text {
			t.Errorf("%q came back as %q", text, got)
		}
	}
	parts := []string{"- ", "1. ", "2. ", "3. ", "  ", "   ", "\n", "\n", "a", "b c", "-", "."}
	for range 5000 {
		var b strings.Builder
		for range rand.IntN(24) {
			b.WriteString(parts[rand.IntN(len(parts))])
		}
		if got := round(b.String()); got != b.String() {
			t.Fatalf("%q came back as %q", b.String(), got)
		}
	}
	var doc adf
	if err := json.Unmarshal([]byte(`{"type":"doc","content":[
		{"type":"paragraph","content":[{"type":"text","text":"Ask "},{"type":"mention","attrs":{"id":"5","text":"@Sam"}},{"type":"text","text":" about "},{"type":"inlineCard","attrs":{"url":"https://example.org/a"}}]},
		{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Acceptance criteria"}]},
		{"type":"bulletList","content":[
			{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Shows the reason"}]},
				{"type":"orderedList","attrs":{"order":3},"content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"in the list"}]}]}]}]},
			{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Stays short"}]}]}]},
		{"type":"taskList","content":[{"type":"taskItem","attrs":{"state":"DONE"},"content":[{"type":"text","text":"Asked"}]},{"type":"taskItem","attrs":{"state":"TODO"},"content":[{"type":"text","text":"Built"}]}]}
	]}`), &doc); err != nil {
		t.Fatal(err)
	}
	want := "Ask @Sam about https://example.org/a\nAcceptance criteria\n- Shows the reason\n  3. in the list\n- Stays short\n- [x] Asked\n- [ ] Built"
	if got := doc.plain(); got != want {
		t.Fatalf("got %q", got)
	}
}

func TestDescriptionShowsItsFormatting(t *testing.T) {
	const (
		text = `{"type":"text","text":"Plain"}`
		bold = `{"type":"text","text":"Bold","marks":[{"type":"textColor","attrs":{"color":"#fff"}},{"type":"strong"}]}`
		link = `{"type":"text","text":"report","marks":[{"type":"link","attrs":{"href":"https://example.org/r"}},{"type":"em"}]}`
	)
	node := func(kind string, content ...string) string {
		return `{"type":"` + kind + `","content":[` + strings.Join(content, ",") + `]}`
	}
	line := func(content ...string) string { return node("paragraph", content...) }
	with := func(attrs, node string) string {
		return strings.Replace(node, `,"content"`, `,"attrs":`+attrs+`,"content"`, 1)
	}
	tokens := func(kind string, content ...string) string {
		return `{"type":"` + kind + `","tokens":[` + strings.Join(content, ",") + `]}`
	}
	deep := line(text)
	for range 40 {
		deep = node("blockquote", deep)
	}
	for name, tc := range map[string]struct{ doc, want string }{
		"nothing":   {"", "null"},
		"lines":     {line(text) + "," + line() + "," + line(text, `{"type":"hardBreak"}`, text), "null"},
		"mention":   {line(text, `{"type":"mention","attrs":{"text":"@Sam"}}`), "[" + tokens("paragraph", text, `{"type":"mention","text":"@Sam"}`) + "]"},
		"heading":   {with(`{"level":2}`, node("heading", text)), `[{"type":"heading","depth":2,"tokens":[` + text + `]}]`},
		"marks":     {line(bold, link), "[" + tokens("paragraph", tokens("strong", `{"type":"text","text":"Bold"}`), tokens("em", `{"type":"link","href":"https://example.org/r","tokens":[{"type":"text","text":"report"}]}`)) + "]"},
		"code":      {line(`{"type":"text","text":"a*b","marks":[{"type":"strong"},{"type":"code"}]}`), "[" + tokens("paragraph", tokens("strong", `{"type":"codespan","text":"a*b"}`)) + "]"},
		"bad marks": {line(`{"type":"text","text":"Plain","marks":[{"type":"link","attrs":{"href":5}}]}`), "null"},
		"address":   {line(`{"type":"inlineCard","attrs":{"url":"https://example.org/a"}}`), "[" + tokens("paragraph", `{"type":"inline_card","text":"example.org / a","href":"https://example.org/a"}`) + "]"},
		"list": {node("bulletList", node("listItem", line(text), with(`{"order":3}`, node("orderedList", node("listItem", line(text), line(text)))))),
			`[{"type":"list","items":[` + tokens("list_item", tokens("text", text), `{"type":"list","start":3,"ordered":true,"items":[`+tokens("list_item", tokens("text", text), tokens("paragraph", text))+`]}`) + `]}]`},
		"tasks": {node("taskList", with(`{"state":"DONE"}`, node("taskItem", text)), node("taskList", with(`{"state":"TODO"}`, node("taskItem", text)))),
			`[{"type":"list","items":[` + tokens("list_item", `{"type":"checkbox","checked":true}`, tokens("text", text), `{"type":"list","items":[`+tokens("list_item", `{"type":"checkbox"}`, tokens("text", text))+`]}`) + `]}]`},
		"code block": {with(`{"language":"go"}`, node("codeBlock", `{"type":"text","text":"a\n  b"}`)), `[{"type":"code","text":"a\n  b","lang":"go"}]`},
		"picture":    {node("mediaSingle", `{"type":"media","attrs":{"id":"m","alt":"error.png"}}`, node("caption", text)), `[{"type":"media_single","tokens":[` + text + `],"items":[{"type":"media","text":"error.png","mediaType":"file"}]}]`},
		"panel":      {node("panel", line(text)) + `,{"type":"rule"}`, `[{"type":"panel","tone":"info","tokens":[` + tokens("paragraph", text) + `]},{"type":"hr"}]`},
		"table": {node("table", node("tableRow", node("tableHeader", line(text)), with(`{"colspan":2}`, node("tableHeader", line(text)))), node("tableRow", node("tableHeader", line(text)), node("tableCell", line(text), line(text)), node("tableCell", node("bulletList", node("listItem", line(text)))))),
			`[{"type":"table","header":[{"tokens":[` + text + `]},{"colspan":2,"tokens":[` + text + `]}],"rows":[[{"headerCell":true,"tokens":[` + text + `]},{"tokens":[` + tokens("paragraph", text) + `,` + tokens("paragraph", text) + `]},{"tokens":[{"type":"list","items":[` + tokens("list_item", tokens("text", text)) + `]}]}]]}]`},
		"cells across rows": {node("table", node("tableRow", with(`{"rowspan":2}`, node("tableCell", line(text))), node("tableCell", line(text)))) + `,{"type":"rule"}`,
			`[{"type":"table","rows":[[{"rowspan":2,"tokens":[` + text + `]},{"tokens":[` + text + `]}]]},{"type":"hr"}]`},
	} {
		var doc adf
		if err := json.Unmarshal([]byte(node("doc", tc.doc)), &doc); err != nil {
			t.Fatal(name, err)
		}
		if got, _ := json.Marshal(doc.rich()); string(got) != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", name, got, tc.want)
		}
	}
	var doc adf
	if err := json.Unmarshal([]byte(node("doc", deep)), &doc); err != nil {
		t.Fatal(err)
	}
	if got, _ := json.Marshal(doc.rich()); strings.Count(string(got), "blockquote") != richDepth || !strings.Contains(string(got), "Plain") {
		t.Fatal("a deep text is lost", string(got))
	}
	// Empty cells take room too, so a table with too many of them shows as lines.
	wide := node("tableRow", with(`{"colspan":64}`, node("tableCell", line(text))))
	if err := json.Unmarshal([]byte(node("doc", node("table", slices.Repeat([]string{wide}, richCells/richColumns+1)...))), &doc); err != nil {
		t.Fatal(err)
	}
	if got := doc.rich(); got != nil {
		t.Fatal("a table without a limit", len(got))
	}
}

// The text of a ticket always arrives, with or without its formatting.
func TestFormattedTextsFitIntoAnAnswer(t *testing.T) {
	log := strings.Repeat("<a>\n", 800)
	small := []token{{Type: "code", Text: "one"}}
	issue := Issue{Rich: small, Comments: []Comment{{Rich: []token{{Type: "code", Text: strings.Repeat(log, 30)}}}}}
	for range 40 {
		issue.Comments = append(issue.Comments, Comment{Body: log, Rich: []token{{Type: "code", Text: log}}})
	}
	issue.Comments = append(issue.Comments, Comment{Rich: small})
	bare := issue
	bare.Rich, bare.Comments = nil, slices.Clone(issue.Comments)
	for i := range bare.Comments {
		bare.Comments[i].Rich = nil
	}
	if size := ipc.Size(bare); size > ipc.MaxReplyBytes-otherRoom {
		t.Fatal("the text alone has no room", size)
	}
	if size := ipc.Size(issue); size <= ipc.MaxReplyBytes {
		t.Fatal("nothing to leave out", size)
	}
	issue.fit()
	if size := ipc.Size(issue); size > ipc.MaxReplyBytes-otherRoom {
		t.Fatal("an answer above its limit", size)
	}
	last := len(issue.Comments) - 1
	if issue.Rich == nil || issue.Comments[0].Rich != nil || issue.Comments[1].Rich == nil || issue.Comments[last-1].Rich != nil || issue.Comments[last].Rich == nil {
		t.Fatal("a large text takes the formatting of the others")
	}
}

func TestCommentsFitIntoAnAnswer(t *testing.T) {
	rows := make([]map[string]any, 60)
	for i := range rows {
		rows[i] = map[string]any{"id": i + 1, "body": strings.Repeat("<", 20000), "user": map[string]any{"id": 7, "login": "other"}, "created_at": "c", "updated_at": "c"}
	}
	answers := map[string]any{
		"/user":                                map[string]any{"id": 42, "login": "demo"},
		"/repos/example/app":                   map[string]any{"id": 3, "full_name": "example/app"},
		"/repos/example/app/issues/7":          map[string]any{"id": 45, "number": 7, "updated_at": "r", "title": "Issue", "state": "open"},
		"/repos/example/app/issues/7/comments": rows,
	}
	rt := func(r *http.Request) (*http.Response, error) {
		data, err := json.Marshal(answers[r.URL.Path])
		if answers[r.URL.Path] == nil || err != nil {
			return nil, fmt.Errorf("unexpected call")
		}
		return ok(string(data))
	}
	bindings := []Binding{{Account: Account{ID: "b", Host: "github.com", Provider: "github", Scopes: []string{"example/app"}}, Principal: "42", Token: "sandbox", Containers: map[string]string{"example/app": "3"}}}
	res, err := execute(t, rt, bindings, "issue.get", args{"id": "b.3.45.7"})
	if err != nil {
		t.Fatal(err)
	}
	issue := res.View.(Issue)
	if size := ipc.Size(issue); !issue.Incomplete || len(issue.Comments) == 0 || size > ipc.MaxReplyBytes-otherRoom {
		t.Fatal("an answer above its limit", len(issue.Comments), size)
	}
}

func TestEditKeepsUntouchedFormatting(t *testing.T) {
	read := func(data string) adf {
		var doc adf
		if err := json.Unmarshal([]byte(data), &doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}
	saved := func(doc adf, text string) adf {
		data, err := json.Marshal(doc.revise(text))
		if err != nil {
			t.Fatal(err)
		}
		return read(string(data))
	}
	const (
		linked   = `{"type":"paragraph","content":[{"type":"text","text":"Read the "},{"type":"text","text":"report","marks":[{"type":"link","attrs":{"href":"https://example.org/r"}},{"type":"strong"}]}]}`
		picture  = `{"type":"mediaSingle","attrs":{"layout":"center","width":66.67},"content":[{"type":"media","attrs":{"id":"m","type":"file","collection":""}}]}`
		heading  = `{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Acceptance criteria"}]}`
		criteria = `{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Shows it","marks":[{"type":"em"}]}]}]}]}`
	)
	doc := read(`{"type":"doc","version":1,"content":[` + strings.Join([]string{linked, picture, heading, criteria}, ",") + `]}`)
	blocks := func(doc adf) (list []string) {
		for _, block := range doc.Content {
			data, _ := json.Marshal(block)
			list = append(list, string(data))
		}
		return list
	}
	own := blocks(doc)
	plain := func(text string) string { return blocks(saved(adf{}, text))[0] }
	longer := strings.TrimSuffix(own[3], "]}") + "," + strings.TrimPrefix(plain("- Stays short"), `{"type":"bulletList","content":[`)
	for _, tc := range []struct {
		text string
		want []string
	}{
		{"Read the report\nAcceptance criteria\n- Shows it", own},
		{"Read the report\nAcceptance criteria\n- Shows it\n- Stays short", []string{own[0], own[1], own[2], longer}},
		{"Read the report\nAcceptance criteria\n- Shows more", []string{own[0], own[1], own[2], plain("- Shows more")}},
		{"Read it\nAcceptance criteria\n- Shows it", []string{plain("Read it"), own[1], own[2], own[3]}},
		{"Acceptance criteria\n- Shows it\nRead the report", []string{own[1], own[2], own[3], plain("Read the report")}},
		{"", []string{plain(""), own[1]}},
	} {
		if got := blocks(saved(doc, tc.text)); !slices.Equal(got, tc.want) {
			t.Errorf("%q was saved as %s", tc.text, got)
		}
	}
	parts := []string{"- a", "1. b", "", "  c", "d", "d"}
	text := func() string {
		lines := make([]string, 1+rand.IntN(9))
		for i := range lines {
			lines[i] = parts[rand.IntN(len(parts))]
		}
		return strings.Join(lines, "\n")
	}
	for range 3000 {
		before, after := saved(adf{}, text()), text()
		before.Content = slices.Insert(before.Content, rand.IntN(len(before.Content)+1), read(picture))
		result := saved(before, after)
		if result.plain() != after || !slices.ContainsFunc(result.Content, func(b adf) bool { return b.Type == "mediaSingle" }) {
			t.Fatalf("%q over %q was saved as %q", after, before.plain(), result.plain())
		}
	}
	long := saved(adf{}, strings.Repeat("a\n", 15000))
	if got := saved(long, strings.Repeat("b\n", 15000)); got.plain() != strings.Repeat("b\n", 15000) {
		t.Fatal("a long description was changed")
	}
}

// jiraSiteFake is a Jira site with one ticket. It answers reads that arrive at the same time.
type jiraSiteFake struct {
	t        *testing.T
	mu       sync.Mutex
	fields   map[string]any
	meta     map[string]any
	comments []map[string]any
	created  []map[string]any
	edits    []map[string]any
	ignore   bool
	calls    []string
}

func (f *jiraSiteFake) RoundTrip(r *http.Request) (*http.Response, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	reply := func(v any) (*http.Response, error) {
		data, err := json.Marshal(v)
		if err != nil {
			return nil, err
		}
		return ok(string(data))
	}
	f.calls = append(f.calls, r.Method+" "+r.URL.Path)
	switch r.Method + " " + r.URL.Path {
	case "GET /rest/api/3/myself":
		return ok(`{"accountId":"self","displayName":"Demo"}`)
	case "GET /rest/api/3/project/APP", "GET /rest/api/3/project/12":
		return ok(`{"id":"12","key":"APP","name":"Application","issueTypes":[{"id":"5","name":"Task"}],"components":[{"id":"21","name":"Web"}],"versions":[]}`)
	case "GET /rest/api/3/issue/67":
		issue := map[string]any{"id": "67", "key": "APP-5", "fields": f.fields}
		if strings.Contains(r.URL.Query().Get("expand"), "names,schema") {
			issue["names"] = map[string]any{}
			issue["schema"] = map[string]any{"customfield_42": map[string]string{"custom": "com.pyxis.greenhopper.jira:gh-sprint"}}
		}
		return reply(issue)
	case "GET /rest/api/3/issue/67/transitions":
		return ok("{}")
	case "GET /rest/api/3/issue/67/comment":
		return reply(map[string]any{"comments": f.comments, "total": len(f.comments)})
	case "PUT /rest/api/3/issue/67/comment/4":
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		maps.Copy(f.comments[0], body)
		return ok("{}")
	case "GET /rest/api/3/issue/67/editmeta":
		return reply(map[string]any{"fields": f.meta})
	case "GET /rest/api/3/priority":
		return ok(`[{"id":"3","name":"Medium"}]`)
	case "GET /rest/api/3/label":
		return ok(`{"maxResults":1000,"startAt":0,"total":2,"isLast":true,"values":["backend","mobile"]}`)
	case "GET /rest/api/3/user/assignable/search":
		return ok(`[{"accountId":"sam","displayName":"Sam Lee"},{"accountId":"self","displayName":"Demo"}]`)
	case "GET /rest/agile/1.0/board":
		if r.URL.Query().Get("projectKeyOrId") != "12" {
			f.t.Error("boards of another project")
		}
		return ok(`{"values":[{"id":1,"type":"scrum"},{"id":2,"type":"kanban"},{"id":3,"type":"simple"}]}`)
	case "GET /rest/agile/1.0/board/1/sprint":
		return ok(`{"values":[{"id":9,"name":"Sprint 9","state":"future"},{"id":8,"name":"Sprint 8","state":"active"},{"id":7,"name":"Sprint 7","state":"closed"}]}`)
	case "GET /rest/agile/1.0/board/3/sprint":
		return ok(`{"values":[{"id":8,"name":"Sprint 8","state":"active"}]}`)
	case "GET /rest/api/3/issue/createmeta/12/issuetypes/5":
		return ok(`{"fields":[{"fieldId":"summary"},{"fieldId":"customfield_42","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]}`)
	case "GET /rest/api/3/issue/createmeta/12/issuetypes/6":
		return ok(`{"fields":[{"fieldId":"summary"}]}`)
	case "POST /rest/api/3/issue", "PUT /rest/api/3/issue/67":
		var body struct{ Fields map[string]any }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		if r.Method == "POST" {
			f.created = append(f.created, body.Fields)
			return ok(`{"id":"82","key":"APP-6"}`)
		}
		f.edits = append(f.edits, body.Fields)
		if f.ignore {
			return ok("{}")
		}
		maps.Copy(f.fields, body.Fields)
		// Jira keeps the closed sprints of a ticket beside the current one.
		if id, set := body.Fields["customfield_42"]; set {
			f.fields["customfield_42"] = []any{map[string]any{"id": 7, "name": "Sprint 7", "state": "closed"}}
			if id != nil {
				f.fields["customfield_42"] = append(f.fields["customfield_42"].([]any), map[string]any{"id": id, "name": "Next", "state": "future"})
			}
		}
		f.fields["updated"] = fmt.Sprintf("later %d", len(f.edits))
		return ok("{}")
	}
	return nil, fmt.Errorf("unexpected call")
}

func jiraFixture(t *testing.T) (*jiraSiteFake, []Binding) {
	allowed := func(pairs ...string) map[string]any {
		var values []any
		for pair := range slices.Chunk(pairs, 2) {
			values = append(values, map[string]string{"id": pair[0], "name": pair[1]})
		}
		return map[string]any{"allowedValues": values}
	}
	f := &jiraSiteFake{t: t,
		fields: map[string]any{
			"project": map[string]string{"id": "12", "key": "APP", "name": "Application"}, "updated": "today", "summary": "Refund once",
			"issuetype": map[string]string{"id": "5", "name": "Task"}, "priority": map[string]string{"id": "3", "name": "Medium"},
			"assignee": map[string]string{"accountId": "gone", "displayName": "Left Team"}, "labels": []string{"checkout", "backend"}, "components": []any{map[string]string{"id": "21", "name": "Web"}},
			"fixVersions":    []any{map[string]string{"id": "30", "name": "1.0 archived"}},
			"customfield_42": []any{map[string]any{"id": 7, "name": "Sprint 7", "state": "closed"}, map[string]any{"id": 8, "name": "Sprint 8", "state": "active"}},
		},
		meta: map[string]any{
			"issuetype": allowed("5", "Task", "6", "Bug"), "priority": allowed("2", "High", "3", "Medium"), "components": allowed("21", "Web", "22", "API"),
			"fixVersions": allowed("31", "1.1"), "assignee": map[string]any{}, "labels": map[string]any{},
			"customfield_42": map[string]any{"schema": map[string]string{"custom": "com.pyxis.greenhopper.jira:gh-sprint"}},
			"customfield_50": map[string]any{"allowedValues": "not a list"},
		}}
	return f, []Binding{{Account: Account{ID: "j", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"APP"}}, Principal: "self", Email: "test@example.org", Token: "sandbox", Containers: map[string]string{"APP": "12"}}}
}

func TestJiraEditOffersAndSetsWhatTheTicketTakes(t *testing.T) {
	site, bindings := jiraFixture(t)
	run := func(method string, in args) (Result, error) { return execute(t, site.RoundTrip, bindings, method, in) }
	res, err := run("issue.fields", args{"id": "j.12.67.67"})
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(res.View)
	want := `{"types":[{"id":"5","name":"Task"},{"id":"6","name":"Bug"}],"priorities":[{"id":"2","name":"High"},{"id":"3","name":"Medium"}],` +
		`"assignees":[{"id":"self","name":"Demo"},{"id":"unassigned","name":"Unassigned"},{"id":"sam","name":"Sam Lee"},{"id":"gone","name":"Left Team"}],` +
		`"labels":[{"id":"backend","name":"backend"},{"id":"mobile","name":"mobile"},{"id":"checkout","name":"checkout"}],"newLabels":true,` +
		`"components":[{"id":"21","name":"Web"},{"id":"22","name":"API"}],"versions":[{"id":"31","name":"1.1"},{"id":"30","name":"1.0 archived"}],` +
		`"sprints":[{"id":8,"name":"Sprint 8","state":"active","startDate":"","endDate":""},{"id":9,"name":"Sprint 9","state":"future","startDate":"","endDate":""}],"me":"self",` +
		`"current":{"type":"5","priority":"3","milestone":"","sprint":"8","labels":["checkout","backend"],"assignees":["gone"],"components":["21"],"versions":["30"]},"revision":"today"}`
	if string(data) != want {
		t.Fatalf("got %s", data)
	}
	edit := args{"id": "j.12.67.67", "revision": "today", "title": "Refund once", "type": "6", "priority": "2", "assignees": []string{"self"},
		"labels": []string{"backend", AutopilotLabel}, "components": []string{"22", "21"}, "versions": []string{}, "sprint": "9"}
	if res, err = run("issue.edit", edit); err != nil {
		t.Fatal(err)
	}
	data, _ = json.Marshal(site.edits)
	if string(data) != `[{"assignee":{"accountId":"self"},"components":[{"id":"22"},{"id":"21"}],"customfield_42":9,"fixVersions":[],"issuetype":{"id":"6"},"labels":["backend","autopilot"],"priority":{"id":"2"},"summary":"Refund once"}]` {
		t.Fatalf("sent %s", data)
	}
	if issue := res.View.(Issue); issue.Revision != "later 1" || issue.Assignees != nil && issue.Assignees[0] != "You" {
		t.Fatal("the reply is not the changed ticket")
	}
	// Nobody and the backlog are values too. Other fields stay out of the request.
	if _, err = run("issue.edit", args{"id": "j.12.67.67", "revision": "later 1", "title": "Refund once", "assignees": []string{"unassigned"}, "labels": []string{}, "sprint": ""}); err != nil {
		t.Fatal(err)
	}
	data, _ = json.Marshal(site.edits[1])
	if string(data) != `{"assignee":null,"customfield_42":null,"labels":[],"summary":"Refund once"}` {
		t.Fatalf("sent %s", data)
	}
	// A plain change of the text asks Jira for no options.
	site.calls = nil
	if _, err = run("issue.edit", args{"id": "j.12.67.67", "revision": "later 2", "title": "Refund twice"}); err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(site.calls, func(c string) bool {
		return strings.Contains(c, "editmeta") || strings.Contains(c, "agile") || strings.Contains(c, "user") || strings.Contains(c, "label")
	}) {
		t.Fatalf("needless reads %v", site.calls)
	}
}

func TestJiraEditKeepsLinks(t *testing.T) {
	site, bindings := jiraFixture(t)
	const link = `{"content":[{"marks":[{"attrs":{"href":"https://example.org/r"},"type":"link"}],"text":"Report","type":"text"}],"type":"paragraph"}`
	doc := func() map[string]any {
		var doc map[string]any
		if err := json.Unmarshal([]byte(`{"type":"doc","version":1,"content":[`+link+`,{"type":"paragraph","content":[{"type":"text","text":"Old"}]}]}`), &doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}
	const want = `{"content":[` + link + `,{"content":[{"text":"New","type":"text"}],"type":"paragraph"}],"type":"doc","version":1}`
	site.fields["description"] = doc()
	site.comments = []map[string]any{{"id": "4", "author": map[string]string{"accountId": "self"}, "created": "then", "updated": "then", "body": doc()}}
	if _, err := execute(t, site.RoundTrip, bindings, "issue.edit", args{"id": "j.12.67.67", "revision": "today", "title": "Refund once", "description": "Report\nNew"}); err != nil {
		t.Fatal(err)
	}
	if data, _ := json.Marshal(site.edits[0]["description"]); string(data) != want {
		t.Errorf("the description became %s", data)
	}
	if _, err := execute(t, site.RoundTrip, bindings, "comment.edit", args{"id": "j.12.67.67", "revision": "later 1", "comment": "4", "commentRevision": "then", "body": "Report\nNew"}); err != nil {
		t.Fatal(err)
	}
	if data, _ := json.Marshal(site.comments[0]["body"]); string(data) != want {
		t.Errorf("the comment became %s", data)
	}
	// A cell without its line stays in Jira, so the text that comes back has an empty line there.
	var table any
	if err := json.Unmarshal([]byte(`{"type":"doc","content":[{"type":"table","content":[{"type":"tableRow","content":[
		{"type":"tableCell","content":[`+link+`]},{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"done"}]}]}]}]}]}`), &table); err != nil {
		t.Fatal(err)
	}
	site.fields["description"] = table
	res, err := execute(t, site.RoundTrip, bindings, "issue.edit", args{"id": "j.12.67.67", "revision": "later 1", "title": "Refund once", "description": "Report"})
	if err != nil {
		t.Fatal("a saved text counts as lost", err)
	}
	if text := res.View.(Issue).Description; text != "Report\n" {
		t.Errorf("the table became %q", text)
	}
}

func TestJiraEditRefusesOtherValues(t *testing.T) {
	site, bindings := jiraFixture(t)
	delete(site.meta, "priority")
	edit := func(revision string, change args) error {
		in := args{"id": "j.12.67.67", "revision": revision, "title": "Refund once"}
		maps.Copy(in, change)
		_, err := execute(t, site.RoundTrip, bindings, "issue.edit", in)
		return err
	}
	for name, change := range map[string]args{
		"type of another project": {"type": "11"},
		"field not on the screen": {"priority": "3"},
		"unknown person":          {"assignees": []string{"stranger"}},
		"two people":              {"assignees": []string{"self", "sam"}},
		"nobody at all":           {"assignees": []string{}},
		"repeated component":      {"components": []string{"21", "21"}},
		"archived version":        {"versions": []string{"29"}},
		"closed sprint":           {"sprint": "7"},
		"sprint of another shape": {"sprint": "8 OR 1=1"},
		"field of GitHub":         {"milestone": "1"},
		"label of two words":      {"labels": []string{"on hold"}},
		"label without a word":    {"labels": []string{""}},
		"endless label":           {"labels": []string{strings.Repeat("a", 256)}},
		"repeated label":          {"labels": []string{"backend", "backend"}},
		"unknown field":           {"reporter": "self"},
	} {
		if err := edit("today", change); err != invalid {
			t.Errorf("%s: %v", name, err)
		}
	}
	delete(site.meta, "labels")
	if err := edit("today", args{"labels": []string{"backend"}}); err != invalid {
		t.Errorf("labels that are not on the edit screen: %v", err)
	}
	if err := edit("yesterday", args{"type": "6"}); err != stale {
		t.Errorf("an old revision was accepted: %v", err)
	}
	if _, err := execute(t, site.RoundTrip, bindings, "issue.fields", args{"id": "j.13.67.67"}); err != denied {
		t.Errorf("another project was read: %v", err)
	}
	if len(site.edits) > 0 {
		t.Fatalf("sent %v", site.edits)
	}
	site.ignore = true
	if err := edit("today", args{"type": "6"}); err != unknown {
		t.Errorf("a change that Jira ignored was confirmed: %v", err)
	}
}

func TestJiraWithoutSprints(t *testing.T) {
	site, bindings := jiraFixture(t)
	rt := func(r *http.Request) (*http.Response, error) {
		if strings.HasPrefix(r.URL.Path, "/rest/agile/") {
			return &http.Response{StatusCode: 403, Body: http.NoBody}, nil
		}
		return site.RoundTrip(r)
	}
	for _, in := range []args{{"id": "j.12.67.67"}, {"id": "j", "scope": "APP"}} {
		res, err := execute(t, rt, bindings, "issue.fields", in)
		if err != nil || res.View.(Fields).Sprints != nil {
			t.Fatalf("sprints of a site without them: %v", err)
		}
	}
	if _, err := execute(t, rt, bindings, "issue.edit", args{"id": "j.12.67.67", "revision": "today", "title": "Refund once", "sprint": ""}); err != invalid || len(site.edits) > 0 {
		t.Fatalf("moved a ticket between sprints that nobody saw: %v", err)
	}
}

func TestNewTicketTakesASprintAndLabels(t *testing.T) {
	site, bindings := jiraFixture(t)
	res, err := execute(t, site.RoundTrip, bindings, "issue.fields", args{"id": "j", "scope": "APP"})
	if err != nil {
		t.Fatal(err)
	}
	if f := res.View.(Fields); !f.NewLabels || !slices.Equal(ids(f.Labels), []string{"backend", "mobile"}) {
		t.Fatalf("offered %+v", f)
	}
	site.calls = nil
	in := args{"id": "j", "scope": "APP", "type": "5", "title": "Refund", "sprint": "9", "assignees": []string{"unassigned"}, "components": []string{"21"}, "labels": []string{"mobile", AutopilotLabel}}
	if _, err := execute(t, site.RoundTrip, bindings, "issue.create", in); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(site.created)
	if string(data) != `[{"assignee":null,"components":[{"id":"21"}],"customfield_42":9,"issuetype":{"id":"5"},"labels":["mobile","autopilot"],"project":{"id":"12"},"summary":"Refund"}]` {
		t.Fatalf("sent %s", data)
	}
	if slices.Contains(site.calls, "GET /rest/api/3/label") {
		t.Error("a new ticket waits for a list that it does not need")
	}
	in["labels"] = []string{"on hold"}
	if _, err := execute(t, site.RoundTrip, bindings, "issue.create", in); err != invalid {
		t.Fatalf("a label of two words: %v", err)
	}
	in["labels"], in["sprint"] = []string{}, "7"
	if _, err := execute(t, site.RoundTrip, bindings, "issue.create", in); err != invalid {
		t.Fatalf("closed sprint: %v", err)
	}
	c := client{ctx: t.Context(), transport: transport(site.RoundTrip), Binding: bindings[0], scope: "APP", container: "12"}
	if _, err := c.create(create{Title: "Refund", Type: "6", Sprint: "9"}); err != invalid || len(site.created) != 1 {
		t.Fatalf("a type without the field: %v", err)
	}
}

func TestGitHubEditSetsFields(t *testing.T) {
	var mu sync.Mutex
	var sent []string
	labels, dropped := `[{"name":"bug"},{"name":"old label"}]`, false
	rt := func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method + " " + r.URL.Path {
		case "GET /user":
			return ok(`{"id":42,"login":"demo"}`)
		case "GET /repos/example/app":
			return ok(`{"id":3,"full_name":"example/app"}`)
		case "GET /repos/example/app/labels":
			return ok(`[{"name":"bug"},{"name":"help wanted"}]`)
		case "GET /repos/example/app/assignees":
			return ok(`[{"id":47,"login":"other"},{"id":42,"login":"demo"}]`)
		case "GET /repos/example/app/milestones":
			return ok(`[{"number":2,"title":"October"}]`)
		case "GET /repos/example/app/issues/7/comments":
			return ok(`[]`)
		case "GET /repos/example/app/issues/7":
			if len(sent) > 0 && !dropped {
				return ok(`{"id":45,"number":7,"updated_at":"s","title":"Issue","state":"open","labels":[{"name":"help wanted"},{"name":"bug"}],"assignees":[{"id":42,"login":"demo"}]}`)
			}
			return ok(`{"id":45,"number":7,"updated_at":"r","title":"Issue","state":"open","labels":` + labels + `,"assignees":[],"milestone":{"number":2,"title":"October"}}`)
		case "PATCH /repos/example/app/issues/7":
			var body json.RawMessage
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				return nil, err
			}
			sent = append(sent, string(body))
			return ok("{}")
		}
		return nil, fmt.Errorf("unexpected call")
	}
	bindings := []Binding{{Account: Account{ID: "b", Host: "github.com", Provider: "github", Scopes: []string{"example/app"}}, Principal: "42", Token: "sandbox", Containers: map[string]string{"example/app": "3"}}}
	res, err := execute(t, rt, bindings, "issue.fields", args{"id": "b.3.45.7"})
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(res.View)
	if string(data) != `{"assignees":[{"id":"other","name":"other"},{"id":"demo","name":"demo"}],"labels":[{"id":"bug","name":"bug"},{"id":"help wanted","name":"help wanted"},{"id":"old label","name":"old label"}],`+
		`"milestones":[{"id":"2","name":"October"}],"sprints":null,"me":"demo","current":{"type":"","priority":"","milestone":"2","sprint":"","labels":["bug","old label"],"assignees":[],"components":[],"versions":[]},"revision":"r"}` {
		t.Fatalf("got %s", data)
	}
	edit := args{"id": "b.3.45.7", "revision": "r", "title": "Issue", "labels": []string{"bug", "help wanted"}, "assignees": []string{"demo"}, "milestone": ""}
	for _, change := range []args{{"labels": []string{"unknown"}}, {"assignees": []string{"stranger"}}, {"milestone": "3"}, {"type": "5"}, {"sprint": "8"}} {
		in := args{"id": "b.3.45.7", "revision": "r", "title": "Issue"}
		maps.Copy(in, change)
		if _, err = execute(t, rt, bindings, "issue.edit", in); err != invalid || len(sent) > 0 {
			t.Fatalf("%v: %v", change, err)
		}
	}
	if _, err = execute(t, rt, bindings, "issue.edit", edit); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || sent[0] != `{"assignees":["demo"],"labels":["bug","help wanted"],"milestone":null,"title":"Issue"}` {
		t.Fatalf("sent %v", sent)
	}
	// GitHub drops labels without an error when the account may not set them.
	dropped = true
	if _, err = execute(t, rt, bindings, "issue.edit", edit); err != unknown {
		t.Fatalf("a dropped label was confirmed: %v", err)
	}
}
