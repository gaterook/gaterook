package trackers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// jiraMeter answers like a Jira site and counts what Atlassian counts: a point
// for each request and one for each object in its answer.
type jiraMeter struct {
	t        *testing.T
	rows     []time.Time
	project  string // what the site says about the project of its tickets
	requests []string
	points   int
	answer   func(*http.Request) *http.Response
}

func (m *jiraMeter) RoundTrip(r *http.Request) (*http.Response, error) {
	m.requests = append(m.requests, r.Method+" "+r.URL.Path)
	m.points++
	if m.answer != nil {
		if res := m.answer(r); res != nil {
			return res, nil
		}
	}
	switch r.URL.Path {
	case "/rest/api/3/myself":
		m.points += 2
		return ok(`{"accountId":"self","displayName":"Demo"}`)
	case "/rest/api/3/field":
		m.points += 200
		return ok(`[{"id":"customfield_7","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]`)
	case "/rest/api/3/project/APP":
		m.points++
		return ok(`{"id":"12","key":"APP"}`)
	case "/rest/api/3/project/WEB":
		m.points++
		return ok(`{"id":"13","key":"WEB"}`)
	case "/rest/api/3/issue/1":
		m.points++
		return ok(fmt.Sprintf(`{"id":"1","key":"APP-1","fields":{"updated":"a","summary":"One","project":%s}}`, m.project))
	case "/rest/api/3/issue/1/transitions", "/rest/api/3/issue/1/comment":
		return ok("{}")
	case "/rest/api/3/issue/1/remotelink":
		return ok("[]")
	case "/rest/api/3/search/jql":
		return m.search(r)
	}
	m.t.Fatal("unexpected request", r.URL.Path)
	return nil, nil
}

func (m *jiraMeter) search(r *http.Request) (*http.Response, error) {
	q := r.URL.Query()
	if !strings.HasSuffix(q.Get("fields"), ",customfield_7") {
		m.t.Fatal("read tickets without their sprint")
	}
	after := time.Time{}
	switch jql := q.Get("jql"); {
	case jql == "project = 12 ORDER BY updated DESC":
	case jql == "project = 13 ORDER BY updated DESC":
		return ok("{}")
	default:
		minutes, found := strings.CutPrefix(jql, `project in (12, 13) AND updated >= "-`)
		minutes, ends := strings.CutSuffix(minutes, `m" ORDER BY updated DESC`)
		n, err := strconv.Atoi(minutes)
		if !found || !ends || err != nil {
			m.t.Fatal("search escaped the selected projects")
		}
		after = time.Now().Add(-time.Duration(n) * time.Minute)
	}
	start, _ := strconv.Atoi(q.Get("nextPageToken"))
	var rows []string
	seen := 0
	for i, updated := range slices.Backward(m.rows) {
		if updated.Before(after) {
			continue
		}
		if seen++; seen > start && len(rows) < 100 {
			rows = append(rows, fmt.Sprintf(`{"id":"%d","key":"APP-%d","fields":{"summary":"Task","updated":"%s","project":%s}}`, i+1, i+1, updated.Format(time.RFC3339), m.project))
		}
	}
	m.points += len(rows)
	next := ""
	if seen > start+100 {
		next = strconv.Itoa(start + 100)
	}
	return ok(fmt.Sprintf(`{"issues":[%s],"nextPageToken":"%s"}`, strings.Join(rows, ","), next))
}

func jiraAccount() Binding {
	return Binding{
		Account:   Account{ID: "j", Host: "example.atlassian.net", Provider: "jira", Scopes: []string{"APP", "WEB"}, Checked: time.Now()},
		Principal: "self", Email: "test@example.org", Token: "sandbox-token", Containers: map[string]string{"APP": "12", "WEB": "13"},
	}
}

// running calls a method like the application does, with one memory for all calls.
func running(t *testing.T, rt http.RoundTripper, known *memory) func([]Binding, string, args) (Result, error) {
	return func(bindings []Binding, method string, in args) (Result, error) {
		t.Helper()
		data, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		c := client{ctx: t.Context(), transport: rt, memory: known, readOnly: !Mutates(method)}
		return c.execute(method, data, bindings)
	}
}

func refuse(status int, headers ...string) *http.Response {
	res := &http.Response{StatusCode: status, Body: http.NoBody, Header: http.Header{}}
	for i := 0; i < len(headers); i += 2 {
		res.Header.Set(headers[i], headers[i+1])
	}
	return res
}

const appProject = `{"id":"12","key":"APP","name":"App"}`

func TestAnOpenListCostsLittle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		site := &jiraMeter{t: t, project: appProject}
		for i := range 1000 {
			site.rows = append(site.rows, time.Now().Add(time.Duration(i-2000)*time.Minute))
		}
		call := running(t, site, &memory{})
		account := []Binding{jiraAccount()}
		result, err := call(account, "issue.list", args{"id": "j"})
		if err != nil || len(result.View.(Page).Issues) != 1000 {
			t.Fatal("list not read", err)
		}
		full := site.points
		site.points, site.requests = 0, nil
		since := time.Now()
		for range 30 {
			time.Sleep(2 * time.Minute)
			site.rows = append(site.rows, time.Now().Add(-time.Second))
			start := time.Now()
			result, err := call(account, "issue.list", args{"id": "j", "since": since.Format(time.RFC3339Nano)})
			if err != nil {
				t.Fatal(err)
			}
			page := result.View.(Page)
			newest := fmt.Sprintf("j.12.%d.%d", len(site.rows), len(site.rows))
			if len(page.Issues) == 0 || len(page.Issues) > 5 || page.Issues[0].ID != newest || page.Next != "" || page.Partial {
				t.Fatalf("missed the last change, %d rows", len(page.Issues))
			}
			since = start
		}
		if site.points > 250 || slices.Contains(site.requests, "GET /rest/api/3/field") {
			t.Fatalf("an hour cost %d points in %d requests, the whole list %d", site.points, len(site.requests), full)
		}
	})
}

func TestChangesStayInsideTheSelectedProjects(t *testing.T) {
	now := time.Now()
	since := now.Add(-time.Minute).Format(time.RFC3339Nano)
	for name, foreign := range map[string]string{
		"another project":         `{"id":"14","key":"OPS"}`,
		"a renamed project":       `{"id":"12","key":"OLD"}`,
		"another with that key":   `{"id":"15","key":"APP"}`,
		"the id of the other one": `{"id":"13","key":"APP"}`,
		"no project":              `{}`,
		"no object":               `null`,
	} {
		site := &jiraMeter{t: t, project: foreign, rows: []time.Time{now}}
		if result, err := running(t, site, &memory{})([]Binding{jiraAccount()}, "issue.list", args{"id": "j", "since": since}); err != denied || result.View.(Page).Issues != nil {
			t.Error(name, "was not refused:", err)
		}
	}

	site := &jiraMeter{t: t, project: appProject, rows: []time.Time{now}}
	call := running(t, site, &memory{})
	list := func(in args) error {
		in["id"] = "j"
		_, err := call([]Binding{jiraAccount()}, "issue.list", in)
		return err
	}
	for name, test := range map[string]struct {
		in   args
		want error
	}{
		"a time of the window":   {args{"since": since}, nil},
		"no time":                {args{"since": "yesterday"}, invalid},
		"a query in it":          {args{"since": since + `" OR project = 14`}, invalid},
		"a cursor as well":       {args{"since": since, "cursor": "x"}, invalid},
		"a time that is to come": {args{"since": now.Add(time.Hour).Format(time.RFC3339)}, stale},
		"a time long ago":        {args{"since": now.Add(-8 * 24 * time.Hour).Format(time.RFC3339)}, stale},
	} {
		if err := list(test.in); err != test.want {
			t.Errorf("%s: got %v, want %v", name, err, test.want)
		}
	}
	if _, err := call(nil, "issue.list", args{"id": "j", "since": since}); err != denied {
		t.Fatal("read changes after a disconnect", err)
	}
	refused := ""
	site.answer = func(r *http.Request) *http.Response {
		if r.URL.Path == refused {
			return refuse(400)
		}
		return nil
	}
	refused = "/rest/api/3/search/jql"
	if err := list(args{"since": since}); err != stale {
		t.Fatal("a refused query did not ask for the whole list", err)
	}
	// The next check of the project finds out that the account cannot see it any more.
	refused = ""
	lost := &jiraMeter{t: t, project: appProject, rows: site.rows, answer: func(r *http.Request) *http.Response {
		if r.URL.Path == "/rest/api/3/project/WEB" {
			return refuse(404)
		}
		return nil
	}}
	if _, err := running(t, lost, &memory{})([]Binding{jiraAccount()}, "issue.list", args{"id": "j", "since": since}); err != denied {
		t.Fatal("listed changes without access to a project", err)
	}
	for range 1100 {
		site.rows = append(site.rows, now)
	}
	site.requests = nil
	searches := func() (n int) {
		for _, r := range site.requests {
			if r == "GET /rest/api/3/search/jql" {
				n++
			}
		}
		return n
	}
	if err := list(args{"since": since}); err != stale || searches() != maxRows/100 {
		t.Fatal("read more changes than an answer holds", err, searches())
	}
}

func TestChangesOfRepositories(t *testing.T) {
	account := Binding{
		Account:   Account{ID: "g", Host: "github.com", Provider: "github", Scopes: []string{"example/app", "example/web"}},
		Principal: "4", Token: "sandbox-token", Containers: map[string]string{"example/app": "3", "example/web": "5"},
	}
	web := `{"id":5,"full_name":"example/web"}`
	since := time.Now().Add(-10 * time.Minute)
	rt := transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/user":
			return ok(`{"id":4,"login":"demo"}`)
		case "/repos/example/app":
			return ok(`{"id":3,"full_name":"example/app"}`)
		case "/repos/example/web":
			return ok(web)
		case "/repos/example/app/issues", "/repos/example/web/issues":
			from, err := time.Parse(time.RFC3339, r.URL.Query().Get("since"))
			if age := since.Sub(from); err != nil || age < 59*time.Minute || age > 61*time.Minute || r.URL.Query().Get("state") != "all" {
				t.Error("unexpected period", r.URL.RawQuery)
			}
			if r.URL.Path == "/repos/example/web/issues" {
				return ok(`[{"id":9,"number":2,"updated_at":"b"}]`)
			}
			if r.URL.Query().Get("page") == "2" {
				return ok(`[{"id":8,"number":1,"updated_at":"a"}]`)
			}
			return ok("[" + strings.Repeat(`{"pull_request":{}},`, 99) + `{"pull_request":{}}]`)
		}
		t.Error("unexpected request", r.URL.Path)
		return ok("{}")
	})
	call := running(t, rt, &memory{})
	in := args{"id": "g", "since": since.Format(time.RFC3339)}
	result, err := call([]Binding{account}, "issue.list", in)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, i := range result.View.(Page).Issues {
		ids = append(ids, i.ID)
	}
	if !slices.Equal(ids, []string{"g.3.8.1", "g.5.9.2"}) {
		t.Fatal("wrong issues", ids)
	}
	// Another repository can have taken the name in the meantime.
	web = `{"id":6,"full_name":"example/web"}`
	if _, err := running(t, rt, &memory{})([]Binding{account}, "issue.list", in); err != denied {
		t.Fatal("listed another repository", err)
	}
}

func TestReadsRelyOnARecentCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		site := &jiraMeter{t: t, project: appProject}
		principal, gone := "self", false
		site.answer = func(r *http.Request) *http.Response {
			switch {
			case r.URL.Path == "/rest/api/3/myself":
				res, _ := ok(`{"accountId":"` + principal + `"}`)
				return res
			case r.URL.Path == "/rest/api/3/issue/1" && gone:
				return refuse(404)
			case r.Method != "GET":
				return refuse(204)
			}
			return nil
		}
		known := &memory{}
		call := running(t, site, known)
		// checks counts how often an action asked who the token belongs to and which project it reads.
		checks := func(account Binding, method string, in args) (int, error) {
			site.requests = nil
			in["id"] = "j.12.1.1"
			_, err := call([]Binding{account}, method, in)
			n := 0
			for _, r := range site.requests {
				if r == "GET /rest/api/3/myself" || r == "GET /rest/api/3/project/APP" {
					n++
				}
			}
			return n, err
		}
		account := jiraAccount()
		read := func(want int, name string) {
			t.Helper()
			if n, err := checks(account, "issue.get", args{}); err != nil || n != want {
				t.Fatalf("%s: %d checks, want %d, %v", name, n, want, err)
			}
		}
		read(2, "first read")
		read(0, "second read")
		if n, err := checks(account, "comment.create", args{"revision": "a", "body": "Hi"}); err != unknown || n != 2 {
			t.Fatal("a change relied on an earlier check", n, err)
		}
		account.Token = "another-token"
		read(2, "another token")
		account.Scopes = []string{"APP"}
		read(2, "other scopes")
		time.Sleep(checkLife - time.Second)
		read(0, "just before the end")
		time.Sleep(time.Second)
		read(2, "after the end")

		gone = true
		if _, err := checks(account, "issue.get", args{}); err != denied {
			t.Fatal("a ticket without access was read", err)
		}
		gone = false
		read(2, "after a refusal")

		principal = "somebody-else"
		if _, err := checks(account, "comment.create", args{"revision": "a", "body": "Hi"}); err != denied {
			t.Fatal("changed a ticket as somebody else", err)
		}
		time.Sleep(checkLife)
		if _, err := checks(account, "issue.get", args{}); err != denied {
			t.Fatal("read a ticket as somebody else", err)
		}
		for key := range known.checked {
			if strings.Contains(key, "token") {
				t.Fatal("the memory holds a credential")
			}
		}
	})
}

// Jira answers a token that it does not accept any more as it answers a
// stranger, so an empty list with a success says nothing about the tickets.
func TestARefusedTokenIsNotAnEmptyList(t *testing.T) {
	for _, reason := range []string{"AUTHENTICATED_FAILED", "AUTHENTICATION_DENIED"} {
		synctest.Test(t, func(t *testing.T) {
			site := &jiraMeter{t: t, project: appProject, rows: []time.Time{time.Now().Add(-time.Hour)}}
			call := running(t, site, &memory{})
			account := []Binding{jiraAccount()}
			listed := func() bool {
				result, err := call(account, "issue.list", args{"id": "j"})
				return err == nil && len(result.View.(Page).Issues) == 1
			}
			if !listed() {
				t.Fatal("list not read")
			}
			stranger := func(r *http.Request) *http.Response {
				if r.URL.Path == "/rest/api/3/myself" {
					return refuse(http.StatusUnauthorized, "X-Seraph-LoginReason", reason)
				}
				if r.URL.Path != "/rest/api/3/search/jql" {
					return refuse(http.StatusNotFound, "X-Seraph-LoginReason", reason)
				}
				res, _ := ok(`{"issues":[]}`)
				res.Header = http.Header{"X-Seraph-Loginreason": {reason}}
				return res
			}
			for method, in := range map[string]args{
				"the whole list": {"id": "j"},
				"the changes":    {"id": "j", "since": time.Now().Format(time.RFC3339)},
				"a ticket":       {"id": "j.12.1.1"},
			} {
				// The token expires a moment after the account was checked.
				site.answer = nil
				if !listed() {
					t.Fatal("list not read")
				}
				site.answer, site.requests = stranger, nil
				name := "issue.list"
				if method == "a ticket" {
					name = "issue.get"
				}
				if _, err := call(account, name, in); err == nil || err.Error() != "AUTH_REQUIRED" {
					t.Fatal(reason, "was not noticed while reading", method, err)
				}
				if slices.Contains(site.requests, "GET /rest/api/3/myself") {
					t.Fatal("the recent check was not in use")
				}
				// From now on nothing relies on the check before.
				site.requests = nil
				if _, err := call(account, name, in); err == nil || !slices.Equal(site.requests, []string{"GET /rest/api/3/myself"}) {
					t.Fatal("the account was not checked again", site.requests, err)
				}
			}
			// An answer to somebody who is signed in names a reason too.
			site.answer = func(r *http.Request) *http.Response {
				if r.URL.Path != "/rest/api/3/myself" {
					return nil
				}
				res, _ := ok(`{"accountId":"self","displayName":"Demo"}`)
				res.Header = http.Header{"X-Seraph-Loginreason": {"OK"}}
				return res
			}
			if !listed() {
				t.Fatal("an accepted token was refused")
			}
		})
	}
}

func TestAReaderCannotChangeAnything(t *testing.T) {
	never := transport(func(*http.Request) (*http.Response, error) {
		t.Fatal("a reader sent a change")
		return nil, nil
	})
	c := client{ctx: t.Context(), transport: never, Binding: jiraAccount(), readOnly: true}
	if err := c.call("PUT", "/rest/api/3/issue/1", args{}, nil); err != denied {
		t.Fatal(err)
	}
}

func TestALimitHoldsTheRequestsUntilItEnds(t *testing.T) {
	github := Binding{
		Account:   Account{ID: "g", Host: "github.com", Provider: "github", Scopes: []string{"example/app"}},
		Principal: "4", Token: "sandbox-token", Containers: map[string]string{"example/app": "3"},
	}
	at := func(d time.Duration) string { return strconv.FormatInt(time.Now().Add(d).Unix(), 10) }
	for name, test := range map[string]struct {
		account Binding
		limit   func() *http.Response
		wait    time.Duration
		want    error
	}{
		"seconds": {jiraAccount(), func() *http.Response { return refuse(429, "Retry-After", "1847") }, 1847 * time.Second, rateLimited},
		"end of the hour": {jiraAccount(), func() *http.Response {
			return refuse(429, "X-RateLimit-Reset", time.Now().Add(20*time.Minute).UTC().Format(time.RFC3339))
		}, 20 * time.Minute, rateLimited},
		"no time":      {jiraAccount(), func() *http.Response { return refuse(429) }, time.Minute, rateLimited},
		"a wrong time": {jiraAccount(), func() *http.Response { return refuse(429, "Retry-After", "99999999999") }, time.Hour, rateLimited},
		"GitHub quota": {github, func() *http.Response {
			return refuse(403, "X-RateLimit-Remaining", "0", "X-RateLimit-Reset", at(10*time.Minute))
		}, 10 * time.Minute, rateLimited},
		"GitHub burst": {github, func() *http.Response { return refuse(403, "Retry-After", "30") }, 30 * time.Second, rateLimited},
		"GitHub 429":   {github, func() *http.Response { return refuse(429, "Retry-After", "30") }, 30 * time.Second, rateLimited},
		"GitHub refuses": {github, func() *http.Response {
			return refuse(403, "X-RateLimit-Remaining", "4000", "X-RateLimit-Reset", at(10*time.Minute))
		}, 0, denied},
		"Jira refuses":       {jiraAccount(), func() *http.Response { return refuse(403, "Retry-After", "30") }, 0, denied},
		"a pause that ended": {jiraAccount(), func() *http.Response { return refuse(429, "Retry-After", "0") }, time.Second, rateLimited},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				sent, limited := 0, true
				rt := transport(func(r *http.Request) (*http.Response, error) {
					sent++
					if limited {
						return test.limit(), nil
					}
					return refuse(404), nil
				})
				call := running(t, rt, &memory{})
				account := []Binding{test.account}
				list := func() error {
					_, err := call(account, "issue.list", args{"id": test.account.ID})
					return err
				}
				until := func() time.Time {
					result, err := call(account, "integration.status", args{})
					if err != nil {
						t.Fatal(err)
					}
					data, _ := json.Marshal(result.View)
					var view []struct{ Limited time.Time }
					if json.Unmarshal(data, &view) != nil || len(view) != 1 || strings.Contains(string(data), "sandbox-token") ||
						strings.Contains(string(data), "limited") == view[0].Limited.IsZero() {
						t.Fatal("wrong account", string(data))
					}
					return view[0].Limited
				}
				if err := list(); err != test.want || sent != 1 {
					t.Fatal("unexpected answer", err, sent)
				}
				if test.wait == 0 {
					if !until().IsZero() || list() != denied || sent != 2 {
						t.Fatal("a refusal counted as a limit")
					}
					return
				}
				if wait := time.Until(until()); wait <= test.wait-time.Second || wait > test.wait {
					t.Fatal("unexpected end", wait)
				}
				time.Sleep(test.wait - time.Second)
				if err := list(); err != rateLimited || sent != 1 {
					t.Fatal("asked again before the end", err, sent)
				}
				limited = false
				time.Sleep(time.Second)
				if err := list(); err != denied || sent != 2 || !until().IsZero() {
					t.Fatal("still waits after the end", err, sent)
				}
			})
		})
	}
}

func TestALimitConcernsOneAccount(t *testing.T) {
	limited := jiraAccount()
	known := &memory{}
	known.pause(limited, time.Minute)
	for name, change := range map[string]func(*Binding){
		"another way to sign in": func(b *Binding) { b.Method = "token" },
		"another site":           func(b *Binding) { b.Host = "other.atlassian.net" },
		"another person":         func(b *Binding) { b.Principal = "somebody-else" },
		"nobody yet":             func(b *Binding) { b.Principal = "" },
	} {
		b := jiraAccount()
		change(&b)
		if !known.pausedUntil(b).IsZero() {
			t.Error(name, "has to wait too")
		}
	}
	renewed := limited
	renewed.Token = "next-token"
	if known.pausedUntil(renewed).IsZero() {
		t.Error("a new token got around the limit")
	}
	// A limit for the changes of one ticket does not hold up the lists.
	known = &memory{}
	site := &jiraMeter{t: t, project: appProject}
	site.answer = func(r *http.Request) *http.Response {
		if r.Method == "POST" {
			return refuse(429, "Retry-After", "600", "RateLimit-Reason", "jira-per-issue-on-write")
		}
		return nil
	}
	call := running(t, site, known)
	if _, err := call([]Binding{limited}, "comment.create", args{"id": "j.12.1.1", "revision": "a", "body": "Hi"}); err != rateLimited {
		t.Fatal(err)
	}
	if _, err := call([]Binding{limited}, "issue.get", args{"id": "j.12.1.1"}); err != nil {
		t.Fatal("a refused change stopped the reads", err)
	}
}

func TestALimitDoesNotEndTheSignIn(t *testing.T) {
	limited := true
	exchanged := 0
	rt := transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/api/v1/oauth/atlassian/token":
			exchanged++
			return brokerResponse(`{"accessToken":"next-access","tokenType":"Bearer","refreshToken":"next-refresh","expiresIn":3600}`)
		case resourcesPath:
			return ok(testSites)
		case "/ex/jira/first/rest/api/3/myself":
			if limited {
				return refuse(429, "Retry-After", "60"), nil
			}
			return ok(`{"accountId":"owner:42","displayName":"Demo"}`)
		case "/ex/jira/first/rest/api/3/project/APP":
			return ok(`{"id":"14","key":"APP"}`)
		}
		t.Fatal("unexpected request", r.URL.Path)
		return nil, nil
	})
	known := &memory{}
	list := []Binding{jiraRotationBinding()}
	before := list[0]
	known.pause(before, time.Minute)
	if changed, err := refresh(t.Context(), list, "verified", rt, known); changed || err != rateLimited || exchanged != 0 || list[0].RefreshToken != before.RefreshToken {
		t.Fatal("spent the refresh token during a limit", err)
	}
	known = &memory{}
	changed, err := refresh(t.Context(), list, "verified", rt, known)
	if !changed || err != rateLimited || exchanged != 1 || list[0].Token != "next-access" || list[0].RefreshToken != "next-refresh" || list[0].Principal != before.Principal {
		t.Fatal("a limit ended the sign-in", err)
	}
	if known.trusts(list[0].fingerprint(), "") {
		t.Fatal("trusts a token that was never verified")
	}
	// The next read verifies the new token, and a token of somebody else stays useless.
	limited = false
	list[0].Principal = "owner:43"
	if _, err := running(t, rt, &memory{})(list, "issue.get", args{"id": "verified.14.20.20"}); err != denied {
		t.Fatal("used an unverified token", err)
	}
}

func TestATokenRenewalKeepsTheList(t *testing.T) {
	rt := transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/api/v1/oauth/atlassian/token":
			return brokerResponse(`{"accessToken":"next-access","tokenType":"Bearer","refreshToken":"next-refresh","expiresIn":3600}`)
		case resourcesPath:
			return ok(testSites)
		case "/ex/jira/first/rest/api/3/myself":
			return ok(`{"accountId":"owner:42","displayName":"Demo"}`)
		case "/ex/jira/first/rest/api/3/project/APP":
			return ok(`{"id":"14","key":"APP"}`)
		}
		t.Fatal("unexpected request", r.URL.Path)
		return nil, nil
	})
	list := []Binding{jiraRotationBinding()}
	old := list[0]
	grant, _ := old.issueGrant()
	handle := issuePosition{token: "next page"}.save(grant)
	other := old
	other.ID = "other"
	foreign, _ := other.issueGrant()
	kept := issuePosition{token: "foreign page"}.save(foreign)
	if changed, err := refresh(t.Context(), list, "verified", rt, nil); !changed || err != nil {
		t.Fatal(err)
	}
	renewed, _ := list[0].issueGrant()
	if at, err := resumeIssues(handle, renewed); err != nil || at.token != "next page" || renewed == grant {
		t.Fatal("the renewal lost the position of a list", err)
	}
	if _, err := resumeIssues(handle, grant); err != stale {
		t.Fatal("the old grant is still good")
	}
	if at, err := resumeIssues(kept, foreign); err != nil || at.token != "foreign page" {
		t.Fatal("the renewal touched another account", err)
	}
	if _, err := resumeIssues(kept, renewed); err != stale {
		t.Fatal("the renewal took a position of another account")
	}
}
