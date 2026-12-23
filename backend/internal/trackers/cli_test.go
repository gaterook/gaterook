package trackers

import (
	"context"
	"errors"
	"iter"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// signedInCLI is a stand-in for the GitHub CLI of one account. It answers from
// files that are named like the path of the request.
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
	script := "#!/bin/sh\ncd '" + dir + `' || exit
if [ "$1" = --version ]; then echo 'gh version 2.95.0 (2026-06-17)'; exit; fi
method=$6
for path in "$@"; do :; done
echo "$method $path" >> calls
[ -e signed-out ] && exit 4
file="answers/$(echo "$method $path" | /usr/bin/sed 's/[?].*//' | /usr/bin/tr / _)"
[ "$method" = GET ] || /bin/cat > body
if [ -e "$file.status" ]; then printf 'HTTP/2.0 %s\r\n\r\n{}' "$(/bin/cat "$file.status")"; exit 1; fi
if [ ! -e "$file" ]; then printf 'HTTP/2.0 404 Not Found\r\n\r\n{}'; exit 1; fi
printf 'HTTP/2.0 200 OK\nContent-Type: application/json\r\n\r\n'
/bin/cat "$file"
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0700); err != nil {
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
	return c.pull(f.bindings, target, create)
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
	// The branch was never pushed.
	g.answer("GET /user", `{"id":5,"login":"developer"}`)
	if err := os.Remove(filepath.Join(g.dir, "answers", "GET _repos_example_app_git_ref_heads_work_issue")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.viaCLI(f.target, false); err != stale {
		t.Fatal(err)
	}
	if n := strings.Count(g.calls(), "POST "); n != 1 {
		t.Fatal("posted", n)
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
	if _, err := c.pull(f.bindings, f.target, false); err == nil || err.Error() == "GITHUB_CLI_REQUIRED" || err.Error() == "GITHUB_SIGN_IN" {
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
	if err != nil || v.Method != "squash" || v.State != "open" || v.Account != "developer" {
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
