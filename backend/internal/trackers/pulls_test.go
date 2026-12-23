package trackers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/github"
)

// checkout is a stand-in for the reviewed branch on this computer.
type checkout struct {
	// The commits that the reviewed one continues.
	history []string
	// What a push does. Its account is the one that signs in.
	push     func() error
	accounts []string
}

func (c *checkout) Holds(_ context.Context, commit string) bool {
	return slices.Contains(c.history, commit)
}
func (c *checkout) Push(_ context.Context, _ *github.CLI, account string) error {
	c.accounts = append(c.accounts, account)
	return c.push()
}

type pullFixture struct {
	t                                                  *testing.T
	from                                               checkout
	bindings                                           []Binding
	target                                             PullTarget
	remoteBase, remoteHead, shared                     string
	posted, requests                                   int
	existing, wrongMode, wrongRepo, moveAfter, timeout bool
}

func testPull(t *testing.T) *pullFixture {
	t.Helper()
	host := "example/app"
	target := PullTarget{Scope: host, Head: "work/issue", Base: "main", HeadSHA: strings.Repeat("a", 40), Title: "Improve lookup", Body: "Reviewed details", Draft: true}
	binding := Binding{Account: Account{ID: "verified", Host: "github.com", Provider: "github", Scopes: []string{host}}, Containers: map[string]string{host: "3"}, Principal: "5", Token: "dummy"}
	return &pullFixture{t: t, bindings: []Binding{binding}, target: target, remoteBase: strings.Repeat("b", 40), remoteHead: target.HeadSHA, shared: strings.Repeat("d", 40)}
}

func (f *pullFixture) run(target PullTarget, create bool) (PullPreview, error) {
	f.t.Helper()
	c := client{ctx: f.t.Context(), transport: transport(f.serve)}
	return c.pull(f.bindings, target, &f.from, create)
}

func (f *pullFixture) serve(r *http.Request) (*http.Response, error) {
	f.requests++
	if r.URL.Host != "api.github.com" || r.Header.Get("Authorization") != "Bearer dummy" {
		f.t.Fatal("unexpected host or actor")
	}
	repo := 3
	if f.wrongRepo {
		repo = 8
	}
	pull := fmt.Sprintf(`{"number":15,"node_id":"PR_1","state":"open","merged":false,"html_url":"https://invalid.example","title":"Improve lookup","body":"Reviewed details","draft":%t,"user":{"id":5},"head":{"ref":"work/issue","sha":"%s","repo":{"id":%d,"full_name":"example/app"}},"base":{"ref":"main","sha":"%s","repo":{"id":3,"full_name":"example/app"}}}`, !f.wrongMode, f.remoteHead, repo, f.remoteBase)
	switch r.Method + " " + r.URL.Path {
	case "GET /user":
		return ok(`{"id":5,"login":"developer"}`)
	case "GET /repos/example/app":
		return ok(`{"id":3,"full_name":"example/app"}`)
	case "GET /repos/example/app/git/ref/heads/main":
		return ok(`{"ref":"refs/heads/main","object":{"type":"commit","sha":"` + f.remoteBase + `"}}`)
	case "GET /repos/example/app/git/ref/heads/work/issue":
		sha := f.remoteHead
		if f.posted > 0 && f.moveAfter {
			sha = strings.Repeat("c", 40)
		}
		return ok(`{"ref":"refs/heads/work/issue","object":{"type":"commit","sha":"` + sha + `"}}`)
	case "GET /repos/example/app/compare/" + f.remoteBase + "..." + f.target.HeadSHA:
		if f.shared == "" {
			return ok(`{"files":[]}`)
		}
		return ok(`{"merge_base_commit":{"sha":"` + f.shared + `"}}`)
	case "GET /repos/example/app/pulls":
		q := r.URL.Query()
		if q.Get("head") != "example:work/issue" || q.Get("state") != "open" || q.Get("base") != "main" {
			f.t.Fatal("unscoped lookup")
		}
		if f.existing || f.posted > 0 {
			return ok("[" + pull + "]")
		}
		return ok("[]")
	case "GET /repos/example/app/pulls/15":
		return ok(pull)
	case "POST /repos/example/app/pulls":
		f.posted++
		var payload map[string]any
		if json.NewDecoder(r.Body).Decode(&payload) != nil || len(payload) != 5 || payload["head"] != "work/issue" || payload["base"] != "main" ||
			payload["title"] != "Improve lookup" || payload["body"] != "Reviewed details" || payload["draft"] != true {
			f.t.Fatal("unexpected PR content")
		}
		if f.timeout {
			return nil, fmt.Errorf("simulated transport interruption")
		}
		return ok(pull)
	}
	f.t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
	return nil, nil
}

func TestPreviewCreateAndReuseSameRepositoryPull(t *testing.T) {
	f := testPull(t)
	preview, e := f.run(f.target, false)
	if e != nil || preview.BaseSHA != f.remoteBase || preview.Shared != f.shared || preview.Account != "developer" || preview.Number != 0 || preview.BindingID != "verified" || f.posted != 0 {
		t.Fatalf("preview failed %v %v", preview, e)
	}
	f.shared = ""
	if _, e := f.run(f.target, false); e != unavailable {
		t.Fatal("a preview that does not know what goes along", e)
	}
	created, e := f.run(preview.PullTarget, true)
	if e != nil || created.Number != 15 || created.URL != "https://github.com/example/app/pull/15" || !created.Draft || f.posted != 1 {
		t.Fatalf("unexpected PR result %v %v", created, e)
	}
	for _, create := range []bool{false, true} {
		current, e := f.run(preview.PullTarget, create)
		if e != nil || current.Number != 15 || f.posted != 1 {
			t.Fatal("duplicate publication")
		}
	}
}

func TestPullRejectsUnknownBranchesAndStaleAuthority(t *testing.T) {
	f := testPull(t)
	if _, e := f.run(f.target, true); e != invalid {
		t.Fatal("created without binding")
	}
	for _, name := range []string{"../main", "main?x", "main#other", "x.lock", "refs/heads/main", "main", "HEAD", "work//issue", "-x", "a:b", "name%2f"} {
		p := f.target
		p.Head = name
		if _, e := f.run(p, false); e != invalid {
			t.Fatalf("accepted branch %q", name)
		}
	}
	if f.requests != 0 {
		t.Fatal("read network before validating target")
	}
	preview, e := f.run(f.target, false)
	if e != nil {
		t.Fatal(e)
	}
	wrong := preview.PullTarget
	wrong.BindingID = "somebody-else"
	if _, e = f.run(wrong, true); e != denied {
		t.Fatal("changed binding accepted")
	}
	f.remoteHead = strings.Repeat("c", 40)
	if _, e = f.run(preview.PullTarget, true); e != git.Diverged {
		t.Fatal("moved head accepted", e)
	}
	// An account of the settings cannot sign Git in, so the person pushes.
	f.from.history = []string{f.remoteHead}
	for _, create := range []bool{false, true} {
		target := preview.PullTarget
		target.Push = true
		if _, e = f.run(target, create); e != stale || len(f.from.accounts) != 0 {
			t.Fatal("pushed without the GitHub CLI", e)
		}
	}
	f.remoteHead = f.target.HeadSHA
	f.remoteBase = strings.Repeat("c", 40)
	if _, e = f.run(preview.PullTarget, true); e != stale {
		t.Fatal("moved base accepted")
	}
	f.bindings = nil
	if _, e = f.run(preview.PullTarget, true); e != denied || f.posted != 0 {
		t.Fatal("disconnected account accepted")
	}
}

// Only the GitHub CLI signs Git in. With an account of the settings the person
// brings new commits to a pull request, and GateRook finds them there.
func TestTheSettingsCannotUpdateAPull(t *testing.T) {
	f := testPull(t)
	older := strings.Repeat("c", 40)
	f.existing, f.remoteHead, f.from.history, f.target.Number = true, older, []string{older}, 15
	if _, e := f.run(f.target, false); e != stale {
		t.Fatal(e)
	}
	f.remoteHead = f.target.HeadSHA
	found, e := f.run(f.target, false)
	if e != nil || found.Number != 15 || found.Push || found.Pushable || found.HeadSHA != f.target.HeadSHA {
		t.Fatal(found, e)
	}
	target := found.PullTarget
	target.HeadSHA, target.Push, f.remoteHead = strings.Repeat("e", 40), true, older
	if _, e := f.run(target, true); e != stale || len(f.from.accounts) != 0 || f.posted != 0 {
		t.Fatal(e, f.from.accounts, f.posted)
	}
}

func TestPullOutcomeReconciliation(t *testing.T) {
	for _, flag := range []string{"timeout", "mode", "move", "different repository"} {
		t.Run(flag, func(t *testing.T) {
			f := testPull(t)
			preview, e := f.run(f.target, false)
			if e != nil {
				t.Fatal(e)
			}
			switch flag {
			case "timeout":
				f.timeout = true
			case "mode":
				f.wrongMode = true
			case "move":
				f.moveAfter = true
			case "different repository":
				f.wrongRepo = true
			}
			if _, e = f.run(preview.PullTarget, true); e != unknown || f.posted != 1 {
				t.Fatalf("wrong failure or repeated POST %v", e)
			}
		})
	}
	f := testPull(t)
	f.existing = true
	f.wrongRepo = true
	if _, e := f.run(f.target, false); e != conflict || f.posted != 0 {
		t.Fatal("cross-repository PR accepted")
	}
}

// openedFixture answers for one pull request that a run opened earlier.
type openedFixture struct {
	t        *testing.T
	bindings []Binding
	ref      PullRef
	// What GitHub has. An action changes it, unless the fixture stops it.
	state, head, headSHA, base string
	draft, merged              bool
	repo                       int
	settings                   string
	// Whether GitHub takes a merge, and its answer about the checks and reviews.
	mergeable, checks string
	// The newest commit that the pull request shares with the one of the run.
	shared string
	// Replaces the answer to an action.
	answer func() (*http.Response, error)
	// Whether an action took effect.
	applies  bool
	requests []string
}

func testOpened(t *testing.T) *openedFixture {
	t.Helper()
	made := testPull(t)
	sha := made.target.HeadSHA
	return &openedFixture{
		t: t, bindings: made.bindings, ref: PullRef{Scope: "Example/App", Head: "work/issue", HeadSHA: sha, Base: "main", Method: "merge", Number: 15},
		state: "open", head: "work/issue", headSHA: sha, base: "main", repo: 3, applies: true,
	}
}

func (f *openedFixture) client() *client {
	return &client{ctx: f.t.Context(), transport: transport(f.serve)}
}

// writes lists the requests that could change something.
func (f *openedFixture) writes() (list []string) {
	for _, r := range f.requests {
		if !strings.HasPrefix(r, "GET ") {
			list = append(list, r)
		}
	}
	return list
}

func (f *openedFixture) serve(r *http.Request) (*http.Response, error) {
	request := r.Method + " " + r.URL.Path
	f.requests = append(f.requests, request)
	if r.URL.Host != "api.github.com" || r.Header.Get("Authorization") != "Bearer dummy" || r.URL.RawQuery != "" && !strings.Contains(r.URL.Path, "/compare/") {
		f.t.Fatal("unexpected host, actor or query")
	}
	var body map[string]any
	if r.Body != nil && json.NewDecoder(r.Body).Decode(&body) != nil {
		f.t.Fatal("unreadable request")
	}
	act := func(done func(), answer string) (*http.Response, error) {
		if f.applies {
			done()
		}
		if f.answer != nil {
			return f.answer()
		}
		return ok(answer)
	}
	switch request {
	case "GET /user":
		return ok(`{"id":5,"login":"developer"}`)
	case "GET /repos/example/app":
		return ok(`{"id":3,"full_name":"example/app"` + f.settings + `}`)
	case "GET /repos/example/app/pulls/15":
		return ok(fmt.Sprintf(`{"number":15,"node_id":"PR_1","state":%q,"merged":%t,"mergeable_state":%q,"draft":%t,"html_url":"https://invalid.example","title":"Improve lookup","body":"Reviewed details","user":{"id":9},"head":{"ref":%q,"sha":%q,"repo":{"id":%d,"full_name":"example/app"}},"base":{"ref":%q,"sha":"%s","repo":{"id":3,"full_name":"example/app"}}}`,
			f.state, f.merged, f.mergeable, f.draft, f.head, f.headSHA, f.repo, f.base, strings.Repeat("b", 40)))
	case "GET /repos/example/app/compare/" + f.headSHA + "..." + f.ref.HeadSHA:
		if f.shared == "" {
			res, err := ok(`{}`)
			res.StatusCode = 404
			return res, err
		}
		return ok(`{"merge_base_commit":{"sha":"` + f.shared + `"}}`)
	case "PUT /repos/example/app/pulls/15/merge":
		if len(body) != 2 || body["sha"] != f.ref.HeadSHA || body["merge_method"] != f.ref.Method {
			f.t.Fatal("the merge is not bound to the confirmed commit", body)
		}
		return act(func() { f.state, f.merged = "closed", true }, `{"merged":true}`)
	case "POST /graphql":
		if len(body) != 2 || body["query"] != toDraft && (f.checks == "" || body["query"] != pullChecks) || fmt.Sprint(body["variables"]) != "map[id:PR_1]" {
			f.t.Fatal("unexpected query", body)
		}
		if body["query"] == pullChecks {
			f.requests = f.requests[:len(f.requests)-1]
			return ok(f.checks)
		}
		return act(func() { f.draft = true }, `{"data":{"convertPullRequestToDraft":{"clientMutationId":null}}}`)
	}
	f.t.Fatalf("unexpected request %s", request)
	return nil, nil
}

func TestReadOpenedPull(t *testing.T) {
	for name, test := range map[string]struct {
		arrange func(*openedFixture)
		state   string
		method  string
	}{
		"open":   {func(f *openedFixture) {}, "open", "merge"},
		"draft":  {func(f *openedFixture) { f.draft = true }, "open", "merge"},
		"merged": {func(f *openedFixture) { f.state, f.merged = "closed", true }, "merged", "merge"},
		"closed": {func(f *openedFixture) { f.state = "closed" }, "closed", "merge"},
		// The commit and the base can move on GitHub. Reading shows them as they are.
		"moved": {func(f *openedFixture) { f.headSHA, f.base = strings.Repeat("c", 40), "develop" }, "open", "merge"},
		"squash only": {func(f *openedFixture) {
			f.settings = `,"allow_merge_commit":false,"allow_squash_merge":true,"allow_rebase_merge":true`
		}, "open", "squash"},
		"rebase only": {func(f *openedFixture) {
			f.settings = `,"allow_merge_commit":false,"allow_squash_merge":false,"allow_rebase_merge":true`
		}, "open", "rebase"},
	} {
		t.Run(name, func(t *testing.T) {
			f := testOpened(t)
			test.arrange(f)
			p, err := f.client().readPull(f.bindings, f.ref)
			if err != nil || p.State != test.state || p.Method != test.method || p.Draft != f.draft || p.HeadSHA != f.headSHA || p.Base != f.base {
				t.Fatal(p, err)
			}
			if p.Number != 15 || p.URL != "https://github.com/example/app/pull/15" || p.Account != "developer" || p.Scope != "example/app" || p.Title != "Improve lookup" || p.Pushable {
				t.Fatal(p)
			}
			if len(f.writes()) != 0 {
				t.Fatal("reading changed something", f.requests)
			}
		})
	}
	for name, arrange := range map[string]func(*openedFixture){
		"another branch":      func(f *openedFixture) { f.head = "work/other" },
		"a fork":              func(f *openedFixture) { f.repo = 8 },
		"an unexpected state": func(f *openedFixture) { f.state, f.merged = "open", true },
	} {
		t.Run("refuses "+name, func(t *testing.T) {
			f := testOpened(t)
			arrange(f)
			if p, err := f.client().readPull(f.bindings, f.ref); err != conflict {
				t.Fatal(p, err)
			}
		})
	}
	f := testOpened(t)
	if _, err := f.client().readPull(nil, f.ref); err != denied || len(f.requests) != 0 {
		t.Fatal("read without an account", err, f.requests)
	}
	f.ref.Number = 0
	if _, err := f.client().readPull(f.bindings, f.ref); err != invalid || len(f.requests) != 0 {
		t.Fatal("read without a number", err, f.requests)
	}
}

func TestAMergeCountsForTheCommitsThatItHas(t *testing.T) {
	theirs := strings.Repeat("c", 40)
	for name, test := range map[string]struct {
		arrange func(*openedFixture)
		want    func(*openedFixture) string
		reads   int
	}{
		"the same commit": {func(*openedFixture) {}, func(f *openedFixture) string { return f.ref.HeadSHA }, 3},
		// The run went on after the merge, so its checkout has the merged commit.
		"later work": {func(f *openedFixture) { f.headSHA, f.ref.From = theirs, &checkout{history: []string{theirs}} }, func(*openedFixture) string { return theirs }, 3},
		// Somebody updated the branch on GitHub, and the run never saw that.
		"an update on GitHub":                 {func(f *openedFixture) { f.headSHA, f.shared = theirs, f.ref.HeadSHA }, func(f *openedFixture) string { return f.ref.HeadSHA }, 4},
		"work on both sides":                  {func(f *openedFixture) { f.headSHA, f.shared = theirs, strings.Repeat("d", 40) }, func(*openedFixture) string { return theirs }, 4},
		"a commit that GitHub does not have":  {func(f *openedFixture) { f.headSHA = theirs }, func(*openedFixture) string { return theirs }, 4},
		"a pull request that was only closed": {func(f *openedFixture) { f.merged = false }, func(*openedFixture) string { return "" }, 3},
	} {
		t.Run(name, func(t *testing.T) {
			f := testOpened(t)
			f.state, f.merged, f.ref.From = "closed", true, &checkout{}
			test.arrange(f)
			if p, err := f.client().readPull(f.bindings, f.ref); err != nil || p.Landed != test.want(f) || len(f.requests) != test.reads {
				t.Fatal(p.Landed, err, f.requests)
			}
		})
	}
	f := testOpened(t)
	if p, err := f.client().mergePull(f.bindings, f.ref); err != nil || p.Landed != f.ref.HeadSHA {
		t.Fatal(p, err)
	}
}

func TestAPullSaysWhatItsMergeWaitsFor(t *testing.T) {
	const run = `{"name":%q,"status":%q,"conclusion":%q,"startedAt":%q,"isRequired":%t,"checkSuite":{"workflowRun":{"event":"push","workflow":{"name":"CI"}}}}`
	check := func(name, status, conclusion string, required bool) string {
		return fmt.Sprintf(run, name, status, conclusion, "2026-01-01T10:00:00Z", required)
	}
	service := func(name, state string, required bool) string {
		return fmt.Sprintf(`{"context":%q,"state":%q,"createdAt":"2026-01-01T10:00:00Z","isRequired":%t}`, name, state, required)
	}
	for name, test := range map[string]struct {
		mergeable, review string
		runs              []string
		waits             string
		running, failed   int
	}{
		"nothing":             {mergeable: "clean"},
		"an older GitHub":     {},
		"hooks of the server": {mergeable: "has_hooks"},
		"conflicts":           {mergeable: "dirty", waits: "conflicts"},
		"newer commits":       {mergeable: "behind", waits: "behind"},
		"no answer yet":       {mergeable: "unknown", waits: "unknown"},
		"required checks": {"blocked", "APPROVED", []string{
			check("build", "IN_PROGRESS", "", true), check("test", "QUEUED", "", true), service("coverage", "EXPECTED", true),
			check("lint", "COMPLETED", "SUCCESS", true), check("docs", "IN_PROGRESS", "", false),
		}, "checks", 3, 0},
		"failed checks": {"blocked", "", []string{
			check("build", "COMPLETED", "FAILURE", true), service("scan", "ERROR", true), check("test", "IN_PROGRESS", "", true), check("docs", "COMPLETED", "FAILURE", false),
		}, "failed checks", 1, 2},
		"a review":           {"blocked", "REVIEW_REQUIRED", []string{check("build", "COMPLETED", "SKIPPED", true)}, "review", 0, 0},
		"a change":           {"blocked", "CHANGES_REQUESTED", nil, "changes", 0, 0},
		"a check and people": {"blocked", "REVIEW_REQUIRED", []string{check("build", "WAITING", "", true)}, "checks review", 1, 0},
		"another rule":       {"blocked", "APPROVED", []string{check("build", "COMPLETED", "NEUTRAL", true)}, "rules", 0, 0},
		// GitHub merges in spite of these, so nothing waits for them.
		"optional checks": {"unstable", "", []string{check("docs", "COMPLETED", "TIMED_OUT", false), check("bench", "PENDING", "", false)}, "", 1, 1},
		"a check that ran again": {"unstable", "", []string{
			check("docs", "COMPLETED", "FAILURE", false), fmt.Sprintf(run, "docs", "COMPLETED", "SUCCESS", "2026-01-01T11:00:00Z", false),
			check("bench", "COMPLETED", "SUCCESS", false), fmt.Sprintf(run, "bench", "IN_PROGRESS", "", "2026-01-01T11:00:00Z", false),
		}, "", 1, 0},
	} {
		t.Run(name, func(t *testing.T) {
			f := testOpened(t)
			answer := func(commit string, total int) string {
				return fmt.Sprintf(`{"data":{"node":{"reviewDecision":%q,"commits":{"nodes":[{"commit":{"oid":%q,"statusCheckRollup":{"contexts":{"totalCount":%d,"nodes":[%s]}}}}]}}}}`,
					test.review, commit, total, strings.Join(test.runs, ","))
			}
			f.mergeable, f.checks = test.mergeable, answer(f.headSHA, len(test.runs))
			read := func() PullPreview {
				t.Helper()
				p, err := f.client().readPull(f.bindings, f.ref)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			if p := read(); strings.Join(p.Waits, " ") != test.waits || p.Running != test.running || p.Failed != test.failed {
				t.Fatal(p.Waits, p.Running, p.Failed)
			}
			if test.running+test.failed == 0 {
				return
			}
			// Numbers of another commit, or of some checks only, are not said.
			for _, checks := range []string{answer(strings.Repeat("c", 40), len(test.runs)), answer(f.headSHA, 101), `{"data":{"node":null},"errors":[{"type":"FORBIDDEN"}]}`, `<html>`} {
				f.checks = checks
				if p := read(); p.Running+p.Failed != 0 || (len(p.Waits) == 0) != (test.waits == "") {
					t.Fatal(checks, p.Waits, p.Running, p.Failed)
				}
			}
		})
	}
	// Nothing else than an open pull request that is ready waits for a merge.
	for _, arrange := range []func(*openedFixture){
		func(f *openedFixture) { f.draft = true },
		func(f *openedFixture) { f.state = "closed" },
		func(f *openedFixture) { f.state, f.merged = "closed", true },
	} {
		f := testOpened(t)
		f.mergeable = "blocked"
		arrange(f)
		if p, err := f.client().readPull(f.bindings, f.ref); err != nil || len(p.Waits) != 0 {
			t.Fatal(p, err)
		}
	}
}

func TestActOnOpenedPull(t *testing.T) {
	merge := func(f *openedFixture) (PullPreview, error) { return f.client().mergePull(f.bindings, f.ref) }
	convert := func(f *openedFixture) (PullPreview, error) { return f.client().draftPull(f.bindings, f.ref) }
	actions := map[string]func(*openedFixture) (PullPreview, error){"merge": merge, "draft": convert}

	f := testOpened(t)
	f.ref.Method = "squash"
	if p, err := merge(f); err != nil || p.State != "merged" || p.Number != 15 {
		t.Fatal(p, err)
	}
	if got := f.writes(); len(got) != 1 || got[0] != "PUT /repos/example/app/pulls/15/merge" {
		t.Fatal(got)
	}
	f = testOpened(t)
	if p, err := convert(f); err != nil || p.State != "open" || !p.Draft {
		t.Fatal(p, err)
	}
	if got := f.writes(); len(got) != 1 || got[0] != "POST /graphql" {
		t.Fatal(got)
	}

	// Anything else than what the person confirmed stops before the first write.
	for name, test := range map[string]struct {
		arrange func(*openedFixture)
		want    error
	}{
		"a draft":                {func(f *openedFixture) { f.draft = true }, stale},
		"a merged one":           {func(f *openedFixture) { f.state, f.merged = "closed", true }, stale},
		"a closed one":           {func(f *openedFixture) { f.state = "closed" }, stale},
		"a newer commit":         {func(f *openedFixture) { f.headSHA = strings.Repeat("c", 40) }, stale},
		"another base":           {func(f *openedFixture) { f.base = "release" }, stale},
		"another branch":         {func(f *openedFixture) { f.head = "work/other" }, conflict},
		"a fork":                 {func(f *openedFixture) { f.repo = 8 }, conflict},
		"a disconnected account": {func(f *openedFixture) { f.bindings = nil }, denied},
		"a recreated repository": {func(f *openedFixture) { f.bindings[0].Containers["example/app"] = "4" }, denied},
		"another person":         {func(f *openedFixture) { f.bindings[0].Principal = "6" }, denied},
		"no commit":              {func(f *openedFixture) { f.ref.HeadSHA = "" }, invalid},
		"an unsafe base":         {func(f *openedFixture) { f.ref.Base = "../main" }, invalid},
	} {
		for action, act := range actions {
			t.Run("refuses to "+action+" "+name, func(t *testing.T) {
				f := testOpened(t)
				test.arrange(f)
				if p, err := act(f); err != test.want || len(f.writes()) != 0 {
					t.Fatal(p, err, f.writes())
				}
			})
		}
	}
	f = testOpened(t)
	f.ref.Method = "force"
	if _, err := merge(f); err != invalid || len(f.requests) != 0 {
		t.Fatal("unknown method", err)
	}

	// GitHub's record decides what happened. The request is never sent twice.
	status := func(code int, body string) func() (*http.Response, error) {
		return func() (*http.Response, error) {
			res, err := ok(body)
			res.StatusCode = code
			return res, err
		}
	}
	lost := func() (*http.Response, error) { return nil, fmt.Errorf("simulated transport interruption") }
	for name, test := range map[string]struct {
		act     func(*openedFixture) (PullPreview, error)
		answer  func() (*http.Response, error)
		applies bool
		want    error
	}{
		"merge that GitHub does not allow yet":   {merge, status(405, `{"message":"Required status check"}`), false, refused},
		"merge of a head that moved meanwhile":   {merge, status(409, `{}`), false, stale},
		"merge without write access":             {merge, status(403, `{}`), false, denied},
		"merge with a lost answer":               {merge, lost, true, nil},
		"merge with a lost request":              {merge, lost, false, unknown},
		"merge that is only announced":           {merge, status(200, `{"merged":true}`), false, unknown},
		"draft that the plan does not offer":     {convert, status(200, `{"data":null,"errors":[{"type":"UNPROCESSABLE"}]}`), false, refused},
		"draft with a lost answer":               {convert, lost, true, nil},
		"draft with a lost request":              {convert, lost, false, unknown},
		"draft with an answer that is not JSON":  {convert, status(200, `<html>`), false, unknown},
		"draft that failed on GitHub's side":     {convert, status(502, ``), false, unknown},
		"draft that is only announced":           {convert, status(200, `{"data":{}}`), false, unknown},
		"draft with a revoked token":             {convert, status(401, `{}`), false, errors.New("AUTH_REQUIRED")},
		"merge while GitHub limits the requests": {merge, status(429, `{}`), false, rateLimited},
	} {
		t.Run(name, func(t *testing.T) {
			f := testOpened(t)
			f.answer, f.applies = test.answer, test.applies
			p, err := test.act(f)
			if fmt.Sprint(err) != fmt.Sprint(test.want) || len(f.writes()) != 1 {
				t.Fatal(p, err, f.writes())
			}
		})
	}
}
