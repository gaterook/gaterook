package trackers

import (
	"context"
	"errors"
	"iter"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// signedInCLI is a stand-in for the GitHub CLI of one account. Its program is
// testdata/gh.
type signedInCLI struct {
	t   *testing.T
	dir string
}

func testCLI(t *testing.T, dir string) signedInCLI {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("The stand-in is a shell script.")
	}
	if err := os.MkdirAll(filepath.Join(dir, "answers"), 0700); err != nil {
		t.Fatal(err)
	}
	script, err := filepath.Abs("testdata/gh")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(script, filepath.Join(dir, "gh")); err != nil {
		t.Fatal(err)
	}
	return signedInCLI{t, dir}
}

func (g signedInCLI) answer(request, text string) {
	g.t.Helper()
	if err := os.WriteFile(filepath.Join(g.dir, "answers", strings.ReplaceAll(request, "/", "_")), []byte(text), 0600); err != nil {
		g.t.Fatal(err)
	}
}

func (g signedInCLI) calls() string {
	data, _ := os.ReadFile(filepath.Join(g.dir, "calls"))
	return string(data)
}

// copiesOn makes the folders of the test the only ones with a GitHub CLI.
func copiesOn(t *testing.T, names ...string) []string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dirs := []string{}
	for _, name := range names {
		dirs = append(dirs, filepath.Join(root, name))
	}
	places, own := programs.Places, programs.Dir
	programs.Places, programs.Dir = func() []string { return dirs }, ""
	t.Cleanup(func() {
		programs.Places, programs.Dir = places, own
		// A read that nobody waits for ends by itself and can still write here.
		for i := 0; os.RemoveAll(root) != nil && i < 500; i++ {
			time.Sleep(10 * time.Millisecond)
		}
	})
	return dirs
}

func (g signedInCLI) repository(f *pullFixture) {
	g.answer("GET /user", `{"id":5,"login":"developer"}`)
	g.answer("GET /repos/example/app", `{"id":3,"full_name":"example/app"}`)
	g.answer("GET /repos/example/app/pulls", `[]`)
	g.answer("GET /repos/example/app/git/ref/heads/main", `{"ref":"refs/heads/main","object":{"type":"commit","sha":"`+f.remoteBase+`"}}`)
	g.answer("GET /repos/example/app/git/ref/heads/work/issue", `{"ref":"refs/heads/work/issue","object":{"type":"commit","sha":"`+f.remoteHead+`"}}`)
	g.answer("GET /repos/example/app/compare/"+f.remoteBase+"..."+f.remoteHead, `{"merge_base_commit":{"sha":"`+f.shared+`"}}`)
	pull := `{"number":15,"state":"open","title":"Improve lookup","body":"Reviewed details","draft":true,"user":{"id":5},"head":{"ref":"work/issue","sha":"` + f.remoteHead + `","repo":{"id":3,"full_name":"example/app"}},"base":{"ref":"main","sha":"` + f.remoteBase + `","repo":{"id":3,"full_name":"example/app"}}}`
	g.answer("POST /repos/example/app/pulls", pull)
	g.answer("GET /repos/example/app/pulls/15", pull)
}

// viaCLI runs a request with the stand-ins and with the account of the settings.
func (f *pullFixture) viaCLI(target PullTarget, create bool) (PullPreview, error) {
	f.t.Helper()
	c := publisher(f.t.Context())
	c.transport, c.memory = transport(f.serve), &memory{}
	return c.pull(f.bindings, target, &f.from, create)
}

func TestTheGitHubCLIPublishes(t *testing.T) {
	f := testPull(t)
	f.bindings = nil
	g := testCLI(t, copiesOn(t, "bin")[0])
	g.repository(f)
	preview, err := f.viaCLI(f.target, false)
	if err != nil || preview.Account != "developer" || preview.BindingID != "gh/5" || preview.BaseSHA != f.remoteBase || preview.Shared != f.shared || preview.Number != 0 {
		t.Fatal(preview, err)
	}
	created, err := f.viaCLI(preview.PullTarget, true)
	if err != nil || created.Number != 15 || created.URL != "https://github.com/example/app/pull/15" {
		t.Fatal(created, err)
	}
	if n := strings.Count(g.calls(), "POST "); n != 1 || f.requests != 0 {
		t.Fatal("posted", n, "asked GateRook's own account", f.requests)
	}
	if body, err := os.ReadFile(filepath.Join(g.dir, "body")); err != nil || !strings.Contains(string(body), `"title":"Improve lookup"`) {
		t.Fatal(string(body), err)
	}
	// Somebody else signed in after the person had seen the first account.
	g.answer("GET /user", `{"id":6,"login":"other"}`)
	if _, err := f.viaCLI(preview.PullTarget, true); err != denied {
		t.Fatal(err)
	}
	if n := strings.Count(g.calls(), "POST "); n != 1 {
		t.Fatal("posted", n)
	}
}

const (
	branch = "/repos/example/app/git/ref/heads/work/issue"
	posts  = "POST /repos/example/app/pulls"
)

func (g signedInCLI) has(path, commit string) {
	name := path[strings.Index(path, "/heads/")+1:]
	g.answer("GET "+path, `{"ref":"refs/`+name+`","object":{"type":"commit","sha":"`+commit+`"}}`)
}
func (g signedInCLI) forget(request string) {
	g.t.Helper()
	if err := os.Remove(filepath.Join(g.dir, "answers", strings.ReplaceAll(request, "/", "_"))); err != nil {
		g.t.Fatal(err)
	}
}

// unpushed is a reviewed commit that GitHub does not have. A push brings it there.
func unpushed(t *testing.T) (*pullFixture, signedInCLI) {
	f := testPull(t)
	f.bindings = nil
	// GitHub knows the commit that the work starts from.
	f.target.Before = []string{strings.Repeat("e", 40), strings.Repeat("f", 40)}
	g := testCLI(t, copiesOn(t, "bin")[0])
	g.repository(f)
	g.forget("GET " + branch)
	g.forget("GET /repos/example/app/compare/" + f.remoteBase + "..." + f.target.HeadSHA)
	g.answer("GET /repos/example/app/compare/"+f.remoteBase+"..."+f.target.Before[1], `{"merge_base_commit":{"sha":"`+f.shared+`"}}`)
	f.from.push = func() error { g.has(branch, f.target.HeadSHA); return nil }
	return f, g
}

func TestThePullRequestBringsItsBranch(t *testing.T) {
	f, g := unpushed(t)
	preview, err := f.viaCLI(f.target, false)
	if err != nil || !preview.Push || preview.Number != 0 || preview.Account != "developer" || preview.BaseSHA != f.remoteBase || preview.Shared != f.shared {
		t.Fatal(preview, err)
	}
	if len(f.from.accounts) != 0 || strings.Contains(g.calls(), "POST ") {
		t.Fatal("a preview changed something", f.from.accounts, g.calls())
	}
	f.from.push = func() error {
		if strings.Contains(g.calls(), "POST ") {
			t.Error("the pull request came before its branch")
		}
		g.has(branch, f.target.HeadSHA)
		return nil
	}
	created, err := f.viaCLI(preview.PullTarget, true)
	if err != nil || created.Number != 15 || created.Push || created.HeadSHA != f.target.HeadSHA || !slices.Equal(f.from.accounts, []string{"developer"}) {
		t.Fatal(created, err, f.from.accounts)
	}
	// GitHub has everything now. The same request finds the pull request.
	pull, _ := os.ReadFile(filepath.Join(g.dir, "answers", "POST _repos_example_app_pulls"))
	g.answer("GET /repos/example/app/pulls", "["+string(pull)+"]")
	again, err := f.viaCLI(preview.PullTarget, true)
	if err != nil || again.Number != 15 || len(f.from.accounts) != 1 || strings.Count(g.calls(), "POST ") != 1 {
		t.Fatal(again, err, f.from.accounts)
	}
	// Nothing on GitHub tells how the work continues the base.
	f, g = unpushed(t)
	g.forget("GET /repos/example/app/compare/" + f.remoteBase + "..." + f.target.Before[1])
	if preview, err := f.viaCLI(f.target, false); err != nil || !preview.Push || preview.Shared != "" {
		t.Fatal(preview, err)
	}
}

func TestAPushNeedsWhatThePersonConfirmed(t *testing.T) {
	earlier := strings.Repeat("c", 40)
	for name, test := range map[string]struct {
		arrange func(*pullFixture, signedInCLI, *PullTarget)
		// What a new preview says, or nothing where it works.
		preview, create string
	}{
		"no word about a push": {func(_ *pullFixture, _ signedInCLI, t *PullTarget) { t.Push = false }, "", "STALE"},
		"another account": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.answer("GET /user", `{"id":6,"login":"other"}`)
		}, "", "DENIED"},
		"nobody signed in": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			os.WriteFile(filepath.Join(g.dir, "signed-out"), nil, 0600)
		}, "GITHUB_SIGN_IN", "GITHUB_SIGN_IN"},
		"no right to push": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.answer("GET /repos/example/app", `{"id":3,"full_name":"example/app","permissions":{"pull":true,"push":false}}`)
		}, "DENIED", "DENIED"},
		"a repository that moved": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.answer("GET /repos/example/app", `{"id":3,"full_name":"somebody/app"}`)
		}, "DENIED", "DENIED"},
		"a hidden repository": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.forget("GET /repos/example/app")
		}, "DENIED", "DENIED"},
		"too many requests": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.answer("GET "+branch+".status", "429 Too Many Requests")
		}, "RATE_LIMITED", "RATE_LIMITED"},
		"a base that moved": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.has("/repos/example/app/git/ref/heads/main", earlier)
			g.answer("GET /repos/example/app/compare/"+earlier+"..."+strings.Repeat("f", 40), `{"merge_base_commit":{"sha":"`+earlier+`"}}`)
		}, "", "STALE"},
		"a base that is not there": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.forget("GET /repos/example/app/git/ref/heads/main")
		}, "BASE_MISSING", "BASE_MISSING"},
		"somebody else's commits": {func(_ *pullFixture, g signedInCLI, _ *PullTarget) {
			g.has(branch, earlier)
		}, "BRANCH_DIVERGED", "BRANCH_DIVERGED"},
		"a pull request that is there now": {func(f *pullFixture, g signedInCLI, _ *PullTarget) {
			g.opened(f, earlier)
		}, "", "STALE"},
	} {
		t.Run(name, func(t *testing.T) {
			f, g := unpushed(t)
			preview, err := f.viaCLI(f.target, false)
			if err != nil {
				t.Fatal(err)
			}
			target := preview.PullTarget
			test.arrange(f, g, &target)
			said := func(err error) string {
				if err == nil {
					return ""
				}
				return err.Error()
			}
			if _, err := f.viaCLI(target, true); said(err) != test.create {
				t.Error("create", err)
			}
			if _, err := f.viaCLI(f.target, false); said(err) != test.preview {
				t.Error("preview", err)
			}
			if len(f.from.accounts) != 0 || strings.Contains(g.calls(), "POST ") {
				t.Fatal("it went on", f.from.accounts, g.calls())
			}
		})
	}
}

// opened adds a pull request with a commit of the branch. The base has moved on
// since then. The edits are pairs of what GitHub says and what it says instead.
func (g signedInCLI) opened(f *pullFixture, head string, edits ...string) {
	g.has(branch, head)
	f.from.history = []string{head}
	pull := strings.NewReplacer(edits...).Replace(`{"number":15,"node_id":"PR_1","state":"open","merged":false,"title":"Their title","body":"Their text","draft":false,"user":{"id":9},"head":{"ref":"work/issue","sha":"` + head + `","repo":{"id":3,"full_name":"example/app"}},"base":{"ref":"main","sha":"` + strings.Repeat("9", 40) + `","repo":{"id":3,"full_name":"example/app"}}}`)
	// A list does not say which of its pull requests are merged.
	g.answer("GET /repos/example/app/pulls", "["+strings.Replace(pull, `"merged":false,`, "", 1)+"]")
	g.answer("GET /repos/example/app/pulls/15", pull)
}

func TestAPushBringsNewCommitsToAnOpenPull(t *testing.T) {
	f, g := unpushed(t)
	g.opened(f, strings.Repeat("c", 40))
	preview, err := f.viaCLI(f.target, false)
	if err != nil || !preview.Push || preview.Number != 15 || preview.Title != "Their title" || preview.Draft || preview.HeadSHA != f.target.HeadSHA || preview.Shared != f.shared || preview.URL != "https://github.com/example/app/pull/15" {
		t.Fatal(preview, err)
	}
	pushed, err := f.viaCLI(preview.PullTarget, true)
	if err != nil || pushed.Number != 15 || pushed.Push || pushed.Title != "Their title" || pushed.State != "open" || len(f.from.accounts) != 1 || strings.Contains(g.calls(), "POST ") {
		t.Fatal(pushed, err, f.from.accounts)
	}
	g.opened(f, f.target.HeadSHA)
	found, err := f.viaCLI(f.target, false)
	if err != nil || found.Number != 15 || found.Push || found.BaseSHA != f.remoteBase || len(f.from.accounts) != 1 {
		t.Fatal(found, err, f.from.accounts)
	}
}

// A run that has its pull request brings later commits to that one, and to no other.
func TestNewCommitsStayWithTheirPull(t *testing.T) {
	const theirs = "/repos/example/app/pulls/15"
	older := strings.Repeat("c", 40)
	for name, test := range map[string]struct {
		edits []string
		// What a new preview says, and what the earlier plan ends with.
		preview, create string
	}{
		"closed":             {[]string{`"state":"open"`, `"state":"closed"`}, "CONFLICT", "CONFLICT"},
		"merged":             {[]string{`"state":"open"`, `"state":"closed"`, `"merged":false`, `"merged":true`}, "CONFLICT", "CONFLICT"},
		"for another branch": {[]string{`"ref":"work/issue"`, `"ref":"work/other"`}, "CONFLICT", "CONFLICT"},
		"from a fork":        {[]string{`"repo":{"id":3,"full_name":"example/app"}},"base"`, `"repo":{"id":8,"full_name":"other/app"}},"base"`}, "CONFLICT", "CONFLICT"},
		"another number":     {[]string{`"number":15`, `"number":16`}, "CONFLICT", "CONFLICT"},
		"for another base":   {[]string{`"ref":"main"`, `"ref":"develop"`}, "", "CONFLICT"},
		"as it was":          {nil, "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			f, g := unpushed(t)
			g.has("/repos/example/app/git/ref/heads/develop", older)
			g.answer("GET /repos/example/app/compare/"+older+"..."+f.target.Before[1], `{"merge_base_commit":{"sha":"`+f.shared+`"}}`)
			g.opened(f, older)
			f.target.Number = 15
			plan, err := f.viaCLI(f.target, false)
			if err != nil || !plan.Push || !plan.Pushable || plan.Number != 15 || plan.Base != "main" || plan.Title != "Their title" || plan.HeadSHA != f.target.HeadSHA {
				t.Fatal(plan, err)
			}
			g.opened(f, older, test.edits...)
			said := func(err error) string {
				if err == nil {
					return ""
				}
				return err.Error()
			}
			next, err := f.viaCLI(f.target, false)
			if said(err) != test.preview {
				t.Fatal("preview", next, err)
			}
			updated, err := f.viaCLI(plan.PullTarget, true)
			if said(err) != test.create {
				t.Fatal("create", updated, err)
			}
			pushes := 0
			if test.create == "" {
				pushes = 1
				if updated.Number != 15 || updated.HeadSHA != f.target.HeadSHA || updated.Push || !updated.Pushable || updated.State != "open" {
					t.Fatal(updated)
				}
			}
			if len(f.from.accounts) != pushes || strings.Contains(g.calls(), "POST ") {
				t.Fatal("pushed", f.from.accounts, g.calls())
			}
		})
	}
	// The base can have changed on GitHub, and the text can be longer than one that
	// GateRook writes.
	f, g := unpushed(t)
	g.has("/repos/example/app/git/ref/heads/develop", older)
	g.answer("GET /repos/example/app/compare/"+older+"..."+f.target.Before[1], `{"merge_base_commit":{"sha":"`+f.shared+`"}}`)
	g.opened(f, older, `"ref":"main"`, `"ref":"develop"`, "Their text", strings.Repeat("ж", 40000))
	g.answer("GET /repos/example/app/pulls", `[]`)
	f.target.Number = 15
	plan, err := f.viaCLI(f.target, false)
	if err != nil || plan.Number != 15 || plan.Base != "develop" || plan.BaseSHA != older || plan.Shared != f.shared {
		t.Fatal(plan, err)
	}
	// Somebody pushed the same commit in the meantime, and then closed the pull
	// request. The person agreed to new commits, and not to another pull request.
	g.opened(f, f.target.HeadSHA, `"state":"open"`, `"state":"closed"`, `"ref":"main"`, `"ref":"develop"`)
	if _, err := f.viaCLI(plan.PullTarget, true); err != conflict {
		t.Fatal(err)
	}
	// GitHub closes a pull request whose base goes away. That is what has to be said.
	g.forget("GET /repos/example/app/git/ref/heads/develop")
	if _, err := f.viaCLI(f.target, false); err != conflict {
		t.Fatal(err)
	}
	g.has("/repos/example/app/git/ref/heads/develop", older)
	// While it is open, nothing is left to do, whatever its text says by now.
	g.opened(f, f.target.HeadSHA, "Their title", "A new title", `"ref":"main"`, `"ref":"develop"`)
	for _, create := range []bool{false, true} {
		target := f.target
		if create {
			target = plan.PullTarget
		}
		found, err := f.viaCLI(target, create)
		if err != nil || found.Number != 15 || found.Push || found.HeadSHA != f.target.HeadSHA || found.Title != "A new title" {
			t.Fatal(create, found, err)
		}
	}
	g.forget("GET " + theirs)
	if _, err := f.viaCLI(f.target, false); err != denied {
		t.Fatal(err)
	}
	if len(f.from.accounts) != 0 || strings.Contains(g.calls(), "POST ") {
		t.Fatal(f.from.accounts, g.calls())
	}
}

func TestWhatBecomesOfAPush(t *testing.T) {
	pauses := settling
	settling = []time.Duration{0, 0}
	t.Cleanup(func() { settling = pauses })
	arrives := func(f *pullFixture, g signedInCLI) { g.has(branch, f.target.HeadSHA) }
	for name, test := range map[string]struct {
		push  func(*pullFixture, signedInCLI) error
		want  string
		posts int
	}{
		"GitHub refuses it":       {func(*pullFixture, signedInCLI) error { return errors.New("PUSH_REFUSED") }, "PUSH_REFUSED", 0},
		"GitHub limits it":        {func(*pullFixture, signedInCLI) error { return rateLimited }, "RATE_LIMITED", 0},
		"the account changed":     {func(*pullFixture, signedInCLI) error { return github.SignedOut }, "GITHUB_SIGN_IN", 0},
		"others pushed meanwhile": {func(*pullFixture, signedInCLI) error { return git.Diverged }, "BRANCH_DIVERGED", 0},
		"it never arrived":        {func(*pullFixture, signedInCLI) error { return git.Unsent }, "PUSH_FAILED", 0},
		"only its answer was lost": {func(f *pullFixture, g signedInCLI) error {
			arrives(f, g)
			return git.Unsent
		}, "", 1},
		"nobody knows": {func(_ *pullFixture, g signedInCLI) error {
			g.answer("GET "+branch+".status", "503 Service Unavailable")
			return git.Unsent
		}, "OUTCOME_UNKNOWN", 0},
		"the base moved meanwhile": {func(f *pullFixture, g signedInCLI) error {
			arrives(f, g)
			g.has("/repos/example/app/git/ref/heads/main", strings.Repeat("c", 40))
			return nil
		}, "PULL_MISSING", 0},
		"GitHub does not open the pull request": {func(f *pullFixture, g signedInCLI) error {
			arrives(f, g)
			g.answer(posts+".status", "403 Forbidden")
			return nil
		}, "PULL_MISSING", 1},
		"GitHub needs a moment for the branch": {func(f *pullFixture, g signedInCLI) error {
			arrives(f, g)
			g.answer(posts+".once", "422 Unprocessable Entity")
			return nil
		}, "", 2},
		"GitHub never finds the branch": {func(f *pullFixture, g signedInCLI) error {
			arrives(f, g)
			g.answer(posts+".status", "422 Unprocessable Entity")
			return nil
		}, "PULL_MISSING", 3},
		"the answer about the pull request was lost": {func(f *pullFixture, g signedInCLI) error {
			arrives(f, g)
			g.answer(posts+".status", "502 Bad Gateway")
			return nil
		}, "OUTCOME_UNKNOWN", 1},
	} {
		t.Run(name, func(t *testing.T) {
			f, g := unpushed(t)
			preview, err := f.viaCLI(f.target, false)
			if err != nil {
				t.Fatal(err)
			}
			f.from.push = func() error { return test.push(f, g) }
			created, err := f.viaCLI(preview.PullTarget, true)
			if test.want == "" && (err != nil || created.Number != 15) || test.want != "" && (err == nil || err.Error() != test.want) {
				t.Error(created, err)
			}
			if n := strings.Count(g.calls(), "POST "); n != test.posts || len(f.from.accounts) != 1 {
				t.Error("posted", n, "pushed", f.from.accounts)
			}
		})
	}
}

func TestWhoPublishes(t *testing.T) {
	const missing, signedOut = "GITHUB_CLI_REQUIRED", "GITHUB_SIGN_IN"
	for name, test := range map[string]struct {
		// What each copy has: an account that sees the repository, one that does
		// not, one that GitHub refuses, or none. The person's own copy is first.
		copies   []string
		settings bool
		account  string
		err      string
	}{
		"nothing is there":                           {err: missing},
		"only the settings":                          {settings: true, account: "verified"},
		"nobody signed in":                           {copies: []string{"none"}, err: signedOut},
		"nobody signed in, but the settings have it": {copies: []string{"none"}, settings: true, account: "verified"},
		"both":                                {copies: []string{"sees"}, settings: true, account: "gh/5"},
		"the second copy is signed in":        {copies: []string{"none", "sees"}, account: "gh/5"},
		"GitHub took the sign-in back":        {copies: []string{"refused"}, err: signedOut},
		"another account":                     {copies: []string{"blind"}, err: "DENIED"},
		"another account, then nobody":        {copies: []string{"blind", "none"}, err: "DENIED"},
		"another account, settings have it":   {copies: []string{"blind"}, settings: true, account: "verified"},
		"no connection":                       {copies: []string{"offline", "sees"}, settings: true, err: "UNAVAILABLE"},
		"an answer that names somebody twice": {copies: []string{"strange"}, err: "DENIED"},
		"too many requests":                   {copies: []string{"limited", "sees"}, settings: true, err: "RATE_LIMITED"},
	} {
		t.Run(name, func(t *testing.T) {
			f := testPull(t)
			if !test.settings {
				f.bindings = nil
			}
			names := []string{}
			for i := range test.copies {
				names = append(names, string(rune('a'+i)))
			}
			for i, dir := range copiesOn(t, names...) {
				g := testCLI(t, dir)
				g.repository(f)
				switch test.copies[i] {
				case "none":
					os.WriteFile(filepath.Join(dir, "signed-out"), nil, 0600)
				case "refused":
					g.answer("GET /user.status", "401 Unauthorized")
				case "offline":
					g.answer("GET /user.status", "503 Service Unavailable")
				case "blind":
					os.Remove(filepath.Join(dir, "answers", "GET _repos_example_app"))
				case "limited":
					// GitHub refuses with the same status when an account may not see a repository.
					g.answer("GET /repos/example/app.status", "403 Forbidden\r\nX-Ratelimit-Remaining: 0")
				case "strange":
					g.answer("GET /user", `{"id":5,"login":"dev\u202eeloper"}`)
				}
			}
			preview, err := f.viaCLI(f.target, false)
			if said := ""; err != nil {
				if said = err.Error(); said != test.err {
					t.Fatal(said)
				}
			} else if preview.BindingID != test.account || test.err != "" {
				t.Fatal(preview.BindingID, test.err)
			}
		})
	}
}

func TestAStoppedRequestDoesNotBlameTheAccount(t *testing.T) {
	f := testPull(t)
	g := testCLI(t, copiesOn(t, "bin")[0])
	g.repository(f)
	ctx, cancel := context.WithCancel(t.Context())
	c := publisher(ctx)
	c.transport = transport(func(*http.Request) (*http.Response, error) { t.Error("asked"); return nil, errors.New("x") })
	cancel()
	if _, err := c.pull(f.bindings, f.target, &f.from, false); err == nil || err.Error() == "GITHUB_CLI_REQUIRED" || err.Error() == "GITHUB_SIGN_IN" {
		t.Fatal(err)
	}
}

func TestTheGitHubCLIActsOnAnOpenedPull(t *testing.T) {
	f := testOpened(t)
	g := testCLI(t, copiesOn(t, "bin")[0])
	g.answer("GET /user", `{"id":5,"login":"developer"}`)
	c := &client{ctx: t.Context(), transport: direct, copies: func(ctx context.Context) iter.Seq[*github.CLI] { return github.Copies(ctx) }}
	if _, err := c.readPull(nil, f.ref); err != denied {
		t.Fatal("it cannot see the repository", err)
	}
	g.answer("GET /repos/example/app", `{"id":3,"full_name":"example/app","allow_merge_commit":false,"allow_squash_merge":true}`)
	opened := func(merged string, state string) string {
		return `{"number":15,"node_id":"PR_1","state":"` + state + `","merged":` + merged + `,"title":"Improve lookup","body":"","draft":false,"user":{"id":5},"head":{"ref":"` + f.ref.Head + `","sha":"` + f.headSHA + `","repo":{"id":3,"full_name":"example/app"}},"base":{"ref":"main","sha":"` + strings.Repeat("b", 40) + `","repo":{"id":3,"full_name":"example/app"}}}`
	}
	g.answer("GET /repos/example/app/pulls/15", opened("false", "open"))
	ref := f.ref
	ref.Number = 15
	v, err := c.readPull(nil, ref)
	if err != nil || v.Method != "squash" || v.State != "open" || v.Account != "developer" || !v.Pushable {
		t.Fatal(v, err)
	}
	// The stand-in merges when it is told to.
	ref.HeadSHA, ref.Base, ref.Method = f.headSHA, "main", "squash"
	g.answer("PUT /repos/example/app/pulls/15/merge", `{"merged":true}`)
	if _, err := c.mergePull(nil, ref); err != unknown {
		t.Fatal("GitHub still has it open", err)
	}
	if body, err := os.ReadFile(filepath.Join(g.dir, "body")); err != nil || string(body) != `{"merge_method":"squash","sha":"`+f.headSHA+`"}` {
		t.Fatal(string(body), err)
	}
	g.answer("PUT /repos/example/app/pulls/15/merge.status", "405 Method Not Allowed")
	if _, err := c.mergePull(nil, ref); err != refused {
		t.Fatal(err)
	}
}
