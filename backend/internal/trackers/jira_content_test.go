package trackers

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestFullJiraADFContentRendering(t *testing.T) {
	raw := `{
		"type":"doc","version":1,"content":[
			{"type":"heading","attrs":{"level":2},"marks":[{"type":"alignment","attrs":{"align":"center"}}],"content":[{"type":"text","text":"Overview"}]},
			{"type":"paragraph","content":[
				{"type":"text","text":"Hello "},
				{"type":"mention","attrs":{"id":"1","text":"@Alex"}},
				{"type":"text","text":" "},
				{"type":"status","attrs":{"text":"IN REVIEW","color":"blue"}},
				{"type":"text","text":" on "},
				{"type":"date","attrs":{"timestamp":"1760918400000"}},
				{"type":"text","text":" "},
				{"type":"emoji","attrs":{"shortName":":rocket:","text":"🚀"}}
			]},
			{"type":"paragraph","content":[
				{"type":"text","text":"under","marks":[{"type":"underline"}]},
				{"type":"text","text":"2","marks":[{"type":"subsup","attrs":{"type":"sup"}}]},
				{"type":"text","text":"x","marks":[{"type":"subsup","attrs":{"type":"sub"}}]},
				{"type":"text","text":"alert","marks":[{"type":"textColor","attrs":{"color":"#de350b"}}]},
				{"type":"text","text":"note","marks":[{"type":"backgroundColor","attrs":{"color":"#fffae6"}}]},
				{"type":"text","text":"bad","marks":[{"type":"link","attrs":{"href":"javascript:alert(1)"}}]}
			]},
			{"type":"panel","attrs":{"panelType":"warning"},"content":[{"type":"paragraph","content":[{"type":"text","text":"Check retries"}]}]},
			{"type":"expand","attrs":{"title":"Logs"},"content":[{"type":"codeBlock","attrs":{"language":"json"},"content":[{"type":"text","text":"{\"ok\":true}"}]}]},
			{"type":"decisionList","content":[{"type":"decisionItem","content":[{"type":"text","text":"Use direct upload"}]}]},
			{"type":"layoutSection","content":[
				{"type":"layoutColumn","content":[{"type":"paragraph","content":[{"type":"text","text":"Left"}]}]},
				{"type":"layoutColumn","content":[{"type":"paragraph","content":[{"type":"text","text":"Right"}]}]}
			]},
			{"type":"blockCard","attrs":{"url":"https://example.atlassian.net/browse/PAY-42"}},
			{"type":"embedCard","attrs":{"url":"https://docs.example.org/spec"}},
			{"type":"mediaSingle","content":[
				{"type":"media","attrs":{"type":"file","id":"11111111-2222-3333-4444-555555555555","alt":"shot.png"}},
				{"type":"caption","content":[{"type":"text","text":"Failure screenshot"}]}
			]},
			{"type":"mediaGroup","content":[
				{"type":"media","attrs":{"type":"file","id":"20","alt":"trace.zip"}},
				{"type":"media","attrs":{"type":"external","url":"https://cdn.example.org/diagram.png","alt":"Diagram"}}
			]}
		]
	}`
	var doc adf
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatal(err)
	}
	files := []File{
		{ID: "19", Name: "shot.png", Size: 512, Type: "image/png"},
		{ID: "20", Name: "trace.zip", Size: 2048, Type: "application/zip"},
	}
	rendered := `<img data-media-services-id="11111111-2222-3333-4444-555555555555" src="/rest/api/3/attachment/content/19" alt="shot.png">`
	media := newMediaMap(files, rendered)
	tokens := doc.richWith(media)
	encoded, _ := json.Marshal(tokens)
	s := string(encoded)
	for _, want := range []string{
		`"align":"center"`,
		`"type":"mention","text":"@Alex"`,
		`"type":"status","text":"IN REVIEW","tone":"info"`,
		`"type":"date","text":"2025-10-20"`,
		`"type":"emoji","text":"🚀"`,
		`"type":"underline"`,
		`"type":"sup"`,
		`"type":"sub"`,
		`"type":"color","tone":"danger"`,
		`"type":"mark","tone":"warning"`,
		`"type":"panel","tone":"warning"`,
		`"type":"expand","title":"Logs"`,
		`"type":"decision_list"`,
		`"type":"layout"`,
		`"type":"card","href":"https://example.atlassian.net/browse/PAY-42","title":"PAY-42"`,
		`"type":"card","href":"https://docs.example.org/spec","title":"docs.example.org / spec"`,
		`"type":"media_single"`,
		`"file":"19","mediaType":"image/png","size":512`,
		`"type":"media_group"`,
		`"file":"20","mediaType":"application/zip","size":2048`,
		`"href":"https://cdn.example.org/diagram.png"`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %s in:\n%s", want, s)
		}
	}
	if strings.Contains(s, "javascript:") {
		t.Fatalf("unsafe link leaked into tokens: %s", s)
	}
}

func TestJiraRelationsWebLinksMediaRedirectAndResolve(t *testing.T) {
	rt := func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/rest/api/3/myself":
			return ok(`{"accountId":"self","displayName":"Demo"}`)
		case "/rest/api/3/project/APP":
			return ok(`{"id":"12","key":"APP","name":"Application"}`)
		case "/rest/api/3/issue/67":
			return ok(`{
				"id":"67","key":"APP-5",
				"fields":{
					"project":{"id":"12","key":"APP","name":"Application"},
					"updated":"today","summary":"Media and links","status":{"name":"In Progress","statusCategory":{"key":"indeterminate"}},
					"issuetype":{"id":"5","name":"Task"},
					"attachment":[{"id":"99","filename":"screen.png","mimeType":"image/png","size":4}],
					"description":{"type":"doc","version":1,"content":[
						{"type":"mediaSingle","content":[{"type":"media","attrs":{"type":"file","id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}}]}
					]},
					"parent":{"id":"10","key":"APP-1","fields":{"summary":"Epic","status":{"name":"Open","statusCategory":{"key":"new"}},"issuetype":{"name":"Epic"}}},
					"subtasks":[{"id":"68","key":"APP-6","fields":{"summary":"Sub","status":{"name":"Done","statusCategory":{"key":"done"}},"issuetype":{"name":"Subtask"}}}],
					"issuelinks":[
						{"id":"1","type":{"name":"Blocks","outward":"blocks","inward":"is blocked by"},"outwardIssue":{"id":"70","key":"APP-9","fields":{"summary":"Authorized","status":{"name":"To Do"}}}},
						{"id":"2","type":{"name":"Relates","inward":"relates to"},"inwardIssue":{"id":"88","key":"SEC-1","fields":{"summary":"Other project","status":{"name":"Open"}}}}
					]
				}
			}`)
		case "/rest/api/3/issue/67/transitions":
			return ok(`{"transitions":[]}`)
		case "/rest/api/3/issue/67/comment":
			return ok(`{"comments":[],"total":0}`)
		case "/rest/api/3/issue/67/remotelink":
			return ok(`[
				{"id":1,"relationship":"links to","object":{"url":"https://docs.example.org/runbook","title":"Runbook"}},
				{"id":2,"relationship":"bad","object":{"url":"javascript:alert(1)","title":"Bad"}},
				{"id":3,"relationship":"creds","object":{"url":"https://user:pass@example.org/x","title":"Creds"}}
			]`)
		case "/rest/api/3/attachment/content/99":
			if r.URL.Query().Get("redirect") == "false" {
				return ok("PNG!")
			}
			return &http.Response{
				StatusCode: 303,
				Header:     http.Header{"Location": []string{"https://api.media.atlassian.com/file/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/binary?dl=true"}},
				Body:       http.NoBody,
			}, nil
		case "/rest/api/3/issue/APP-9":
			return ok(`{"id":"70","key":"APP-9","fields":{"project":{"id":"12","key":"APP"}}}`)
		}
		t.Fatalf("unexpected request %s %s", r.Method, r.URL.String())
		return nil, nil
	}
	bindings := []Binding{{
		Account:    Account{ID: "j", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"APP"}},
		Principal:  "self",
		Email:      "test@example.org",
		Token:      "sandbox",
		Containers: map[string]string{"APP": "12"},
	}}
	res, err := execute(t, rt, bindings, "issue.get", args{"id": "j.12.67.67"})
	if err != nil {
		t.Fatal(err)
	}
	issue := res.View.(Issue)
	if issue.Parent == nil || issue.Parent.ID != "j.12.10.10" || issue.Parent.Key != "APP-1" {
		t.Fatalf("wrong parent: %+v", issue.Parent)
	}
	if len(issue.Subtasks) != 1 || issue.Subtasks[0].ID != "j.12.68.68" || issue.Subtasks[0].Phase != "done" {
		t.Fatalf("wrong subtasks: %+v", issue.Subtasks)
	}
	if len(issue.IssueLinks) != 2 || issue.IssueLinks[0].ID != "j.12.70.70" || issue.IssueLinks[1].ID != "" || issue.IssueLinks[1].URL != "https://example.atlassian.net/browse/SEC-1" {
		t.Fatalf("wrong issue links: %+v", issue.IssueLinks)
	}
	if len(issue.WebLinks) != 1 || issue.WebLinks[0].URL != "https://docs.example.org/runbook" || issue.WebLinks[0].Title != "Runbook" {
		t.Fatalf("wrong web links: %+v", issue.WebLinks)
	}
	if len(issue.Rich) != 1 || issue.Rich[0].Type != "media_single" || len(issue.Rich[0].Items) != 1 || issue.Rich[0].Items[0].File != "99" {
		t.Fatalf("media UUID redirect resolution failed: %+v", issue.Rich)
	}
	if issue.Editable != "![screen.png](attachment:99)" {
		t.Fatalf("unexpected editable markdown: %q", issue.Editable)
	}

	// issue.resolve resolves authorized Jira URLs and ignores unauthorized or external ones.
	resolved, err := execute(t, rt, bindings, "issue.resolve", args{"url": "https://example.atlassian.net/browse/APP-9"})
	if err != nil || resolved.View.(map[string]string)["id"] != "j.12.70.70" {
		t.Fatalf("resolve authorized failed: %+v %v", resolved.View, err)
	}
	unauth, err := execute(t, rt, bindings, "issue.resolve", args{"url": "https://example.atlassian.net/browse/SEC-1"})
	if err != nil || unauth.View.(map[string]string)["id"] != "" {
		t.Fatalf("unauthorized project resolved: %+v %v", unauth.View, err)
	}

	// DownloadTo streams verified bytes.
	var buf bytes.Buffer
	c := &client{ctx: t.Context(), transport: transport(rt), readOnly: true}
	meta, err := c.downloadTo(bindings, "j.12.67.67", "99", 1024, &buf)
	if err != nil || meta.Name != "screen.png" || buf.String() != "PNG!" {
		t.Fatalf("downloadTo failed: %+v %q %v", meta, buf.String(), err)
	}
}

func TestMarkdownToADFAuthoringAndRoundTrip(t *testing.T) {
	input := strings.Join([]string{
		"## Summary",
		"",
		"See **bold**, *italic*, ~~old~~, `code`, [docs](https://example.org/docs) and https://example.org/plain.",
		"",
		"> [!WARNING]",
		"> Watch the queue depth.",
		"",
		"```go",
		"fmt.Println(1)",
		"```",
		"",
		"| Name | Value |",
		"| --- | --- |",
		"| Retries | 3 |",
		"",
		"- [ ] First",
		"- [x] Second",
		"",
		"---",
		"",
		"![Diagram](https://cdn.example.org/d.png)",
		"",
		"![Shot](attachment:42)",
	}, "\n")
	resolve := func(id string) (string, bool) {
		if id == "42" {
			return "11111111-2222-3333-4444-555555555555", true
		}
		return "", false
	}
	doc := markdownToADF(input, resolve)
	raw, _ := json.Marshal(doc)
	s := string(raw)
	for _, want := range []string{
		`"type":"heading"`,
		`"type":"strong"`,
		`"type":"em"`,
		`"type":"strike"`,
		`"type":"code"`,
		`"href":"https://example.org/docs"`,
		`"href":"https://example.org/plain"`,
		`"type":"panel","attrs":{"panelType":"warning"}`,
		`"type":"codeBlock","attrs":{"language":"go"}`,
		`"type":"table"`,
		`"type":"tableHeader"`,
		`"type":"taskList"`,
		`"state":"DONE"`,
		`"type":"rule"`,
		`"type":"external","url":"https://cdn.example.org/d.png"`,
		`"id":"11111111-2222-3333-4444-555555555555","type":"file"`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %s in ADF:\n%s", want, s)
		}
	}
	// Unsafe links are never turned into link marks.
	unsafe := markdownToADF("[click](javascript:alert(1)) and ![x](javascript:alert(1))", nil)
	rawUnsafe, _ := json.Marshal(unsafe)
	if strings.Contains(string(rawUnsafe), `"type":"link"`) || strings.Contains(string(rawUnsafe), `"type":"media"`) {
		t.Fatalf("unsafe markdown produced active ADF: %s", rawUnsafe)
	}
}
