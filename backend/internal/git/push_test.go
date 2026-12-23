package git

import (
	"bytes"
	"context"
	"crypto/rand"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// published is a repository whose main branch is on the stand-in for GitHub, and
// a branch of a run with one commit that is only here.
type published struct {
	*gittest.Hub
	t                *testing.T
	root, bare, head string
}

const account = "octo-dev"

func publish(t *testing.T) *published {
	t.Helper()
	gittest.Full(t)
	t.Setenv("TMPDIR", t.TempDir())
	hub := gittest.GitHub(t)
	hub.Accounts = map[string]string{account: "token-of-octo-dev", "someone-else": "token-of-someone-else"}
	root, _, _ := sample(t)
	p := &published{Hub: hub, t: t, root: root, bare: hub.Create("example/app")}
	p.run("push", p.bare, "main")
	p.run("switch", "-c", "update/issue")
	p.head = p.commit("work")
	return p
}

func (p *published) run(args ...string) string { return p.Git(p.root, args...) }

func (p *published) commit(text string) string {
	p.t.Helper()
	if err := os.WriteFile(filepath.Join(p.root, "file"), []byte(text), 0600); err != nil {
		p.t.Fatal(err)
	}
	p.run("add", "file")
	p.run("commit", "-m", "Change the file")
	return p.run("rev-parse", "HEAD")
}

// remote lists what GitHub has.
func (p *published) remote() string {
	return p.Git(p.bare, "for-each-ref", "--format=%(refname) %(objectname)")
}

// signedIn is a password helper that answers for one account.
func signedIn(name, token string) []string {
	const site = "credential.https://github.com."
	return []string{site + "helper=!answer() { [ \"$1\" != get ] || { echo username=" + name + "; echo password=" + token + "; }; }; answer", site + "username=" + account}
}

func (p *published) push(commit string) error {
	return Push(p.t.Context(), p.root, "example/app", commit, "update/issue", signedIn(account, "token-of-octo-dev"), nil)
}

func TestPushSendsTheReviewedCommitAlone(t *testing.T) {
	p := publish(t)
	main := p.remote()
	// None of this belongs to the push: other branches and tags, settings that
	// lead elsewhere or start programs, a hook and a sign-in of somebody else.
	p.run("branch", "private", "main")
	p.run("tag", "-a", "v1", "-m", "v1")
	started := filepath.Join(t.TempDir(), "started")
	program := filepath.Join(filepath.Dir(p.root), "program")
	if err := os.WriteFile(program, []byte("#!/bin/sh\necho \"$0\" >> '"+started+"'\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p.root, ".git", "hooks", "pre-push"), []byte("#!/bin/sh\nexec '"+program+"'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{
		"http.proxy": "http://127.0.0.1:1", "http.https://github.com.proxy": "http://127.0.0.1:1", "http.sslVerify": "false", "http.extraHeader": "X-Private: 1",
		"credential.helper": "!'" + program + "'", "credential.https://github.com.helper": "!'" + program + "'", "core.askPass": program, "core.sshCommand": program,
		"push.followTags": "true", "push.gpgSign": "true", "push.pushOption": "ci.skip", "push.default": "matching", "gpg.program": program,
		"remote.origin.push": "+refs/heads/*:refs/heads/*", "url.https://example.com/.insteadOf": "https://github.com/", "url.https://example.com/.pushInsteadOf": "https://github.com/",
	} {
		p.run("config", key, value)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.WriteFile(filepath.Join(home, ".netrc"), []byte("machine github.com login someone-else password token-of-someone-else\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".gitconfig"), []byte("[http]\n\tproxy = http://127.0.0.1:1\n[core]\n\thooksPath = "+filepath.Join(p.root, ".git", "hooks")+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	before := p.run("for-each-ref") + p.run("config", "--local", "--list")

	if err := p.push(p.head); err != nil {
		t.Fatal(err)
	}
	if got := p.remote(); got != main+"\nrefs/heads/update/issue "+p.head {
		t.Fatal(got)
	}
	requests, _ := p.Requests()
	if len(requests) == 0 || slices.ContainsFunc(requests, func(r string) bool { return !strings.HasSuffix(r, " ") && !strings.HasSuffix(r, " "+account) }) {
		t.Fatal(requests)
	}
	if _, err := os.Stat(started); err == nil {
		t.Fatal("a program of the repository ran")
	}
	if strings.Contains(p.Pushes(), "token-of-someone-else") || strings.Contains(p.Pushes(), "HOME="+home+"\nGIT_OBJECT_DIRECTORY") {
		t.Fatal("somebody else's sign-in")
	}
	// The repository stays as it was, and nothing is left behind.
	if after := p.run("for-each-ref") + p.run("config", "--local", "--list"); after != before {
		t.Fatal(after)
	}
	if left, _ := filepath.Glob(filepath.Join(os.TempDir(), "gaterook-push-*")); len(left) != 0 {
		t.Fatal(left)
	}
	// The same commit again, then a newer one.
	if err := p.push(p.head); err != nil {
		t.Fatal(err)
	}
	next := p.commit("more")
	if err := p.push(next); err != nil || p.remote() != main+"\nrefs/heads/update/issue "+next {
		t.Fatal(err, p.remote())
	}
}

func TestPushTakesOnlyTheReviewedBranch(t *testing.T) {
	p := publish(t)
	older := p.run("rev-parse", "main")
	for name, test := range map[string]struct {
		scope, commit, branch string
		want                  error
	}{
		"the base branch":         {"example/app", older, "main", invalid},
		"another branch":          {"example/app", p.head, "update/other", stale},
		"an earlier commit":       {"example/app", older, "update/issue", stale},
		"a part of a commit":      {"example/app", p.head[:12], "update/issue", invalid},
		"a commit and a branch":   {"example/app", p.head + ":refs/heads/main", "update/issue", invalid},
		"no repository":           {"example", p.head, "update/issue", invalid},
		"another host":            {"example/app.git@example.com", p.head, "update/issue", invalid},
		"a path":                  {"example/../other", p.head, "update/issue", invalid},
		"a name with its ending":  {"example/app.git", p.head, "update/issue", invalid},
		"a name with an argument": {"example/app --force", p.head, "update/issue", invalid},
	} {
		if err := Push(t.Context(), p.root, test.scope, test.commit, test.branch, signedIn(account, "token-of-octo-dev"), nil); err != test.want {
			t.Error(name, err)
		}
	}
	if requests, _ := p.Requests(); len(requests) != 0 {
		t.Fatal(requests)
	}
}

func TestWhyAPushStops(t *testing.T) {
	p := publish(t)
	answer := func(next http.HandlerFunc) func(*published) {
		return func(p *published) {
			p.Refuse(func(w http.ResponseWriter, r *http.Request) bool { next(w, r); return true })
		}
	}
	status := func(code int, text string) func(*published) {
		return answer(func(w http.ResponseWriter, r *http.Request) { http.Error(w, text, code) })
	}
	hook := func(text string) func(*published) {
		return func(p *published) {
			if err := os.WriteFile(filepath.Join(p.bare, "hooks", "pre-receive"), []byte("#!/bin/sh\necho '"+text+"' >&2\nexit 1\n"), 0700); err != nil {
				t.Fatal(err)
			}
		}
	}
	for name, test := range map[string]struct {
		arrange func(*published)
		want    string
	}{
		"a revoked sign-in":      {func(p *published) { p.Accounts[account] = "a-newer-token" }, "GITHUB_SIGN_IN"},
		"an account that cannot": {status(403, "Permission to example/app.git denied to octo-dev."), "DENIED"},
		"a hidden repository":    {status(404, "Repository not found."), "DENIED"},
		"a renamed repository": {answer(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://example.com/other"+r.URL.Path, http.StatusMovedPermanently)
		}), "DENIED"},
		"too many requests":           {status(429, ""), "RATE_LIMITED"},
		"too many requests, with 403": {status(403, "You have exceeded a secondary rate limit."), "RATE_LIMITED"},
		"a rule of the repository":    {hook("error: GH013: Repository rule violations found for refs/heads/update/issue."), "PUSH_REFUSED"},
		"a missing LFS file":          {hook("error: GH008: Your push referenced at least 1 unknown Git LFS object:"), "PUSH_LFS"},
		"a workflow":                  {hook("refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope"), "PUSH_WORKFLOW"},
		"an error on GitHub":          {status(500, ""), "PUSH_FAILED"},
		"a lost connection": {answer(func(w http.ResponseWriter, r *http.Request) {
			panic(http.ErrAbortHandler)
		}), "PUSH_FAILED"},
	} {
		test.arrange(p)
		before := p.remote()
		if err := p.push(p.head); err == nil || err.Error() != test.want {
			t.Error(name, err)
		}
		if after := p.remote(); after != before {
			t.Error(name, after)
		}
		if requests, _ := p.Requests(); len(requests) > 8 {
			t.Error(name, "sent", len(requests), "requests")
		}
		p.Refuse(nil)
		p.Accounts[account] = "token-of-octo-dev"
		os.Remove(filepath.Join(p.bare, "hooks", "pre-receive"))
	}
	// The GitHub CLI answers for no other account than its own.
	silent := []string{"credential.https://github.com.helper=!false", "credential.https://github.com.username=" + account}
	if err := Push(t.Context(), p.root, "example/app", p.head, "update/issue", silent, nil); err == nil || err.Error() != "GITHUB_SIGN_IN" {
		t.Error(err)
	}
}

func TestPushKeepsWhatGitHubHas(t *testing.T) {
	p := publish(t)
	if err := p.push(p.head); err != nil {
		t.Fatal(err)
	}
	// Somebody adds a commit there that this computer does not have.
	theirs := p.Git(p.bare, "commit-tree", p.head+"^{tree}", "-p", p.head, "-m", "theirs")
	p.Git(p.bare, "update-ref", "refs/heads/update/issue", theirs)
	before := p.remote()
	if err := p.push(p.head); err != Diverged {
		t.Fatal(err)
	}
	if err := p.push(p.commit("ours")); err != Diverged {
		t.Fatal(err)
	}
	// The branch was written again here, so it no longer continues that work.
	p.run("reset", "--hard", "main")
	if err := p.push(p.commit("again")); err != Diverged || p.remote() != before {
		t.Fatal(err, p.remote())
	}
}

func TestPushSendsOnlyWhatIsNew(t *testing.T) {
	p := publish(t)
	large := make([]byte, 600_000)
	rand.Read(large)
	p.run("switch", "main")
	p.commit(string(large))
	p.run("push", p.bare, "main")
	// GitHub goes on, and nothing here knows its newest commit.
	theirs := p.Git(p.bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "theirs")
	p.Git(p.bare, "update-ref", "refs/heads/main", theirs)
	p.run("switch", "update/issue")
	p.run("reset", "--hard", "main")
	head := p.commit("work")
	if err := p.push(head); err != nil {
		t.Fatal(err)
	}
	if _, received := p.Requests(); received > 100_000 {
		t.Fatal("sent the history again:", received)
	}
	if !strings.Contains(p.remote(), "refs/heads/update/issue "+head) {
		t.Fatal(p.remote())
	}
}

func TestPushFromAShallowClone(t *testing.T) {
	p := publish(t)
	p.run("switch", "main")
	p.commit("second")
	p.run("push", p.bare, "main")
	root := filepath.Join(filepath.Dir(p.root), "shallow")
	p.run("clone", "--quiet", "--depth", "1", "file://"+p.bare, root)
	theirs := p.Git(p.bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "theirs")
	p.Git(p.bare, "update-ref", "refs/heads/main", theirs)
	p.root = root
	p.run("switch", "-c", "update/issue")
	head := p.commit("work")
	// GitHub does not have to help with finding a commit that both sides have.
	p.Refuse(func(w http.ResponseWriter, r *http.Request) bool {
		reading := strings.Contains(r.URL.RequestURI(), "git-upload-pack")
		if reading {
			http.Error(w, "", http.StatusForbidden)
		}
		return reading
	})
	if err := p.push(head); err != nil || !strings.Contains(p.remote(), "refs/heads/update/issue "+head) {
		t.Fatal(err, p.remote())
	}
}

func TestAStoppedPushLeavesNothingRunning(t *testing.T) {
	p := publish(t)
	reached, ended := make(chan bool, 1), make(chan bool, 1)
	p.Refuse(func(w http.ResponseWriter, r *http.Request) bool {
		reached <- true
		<-r.Context().Done()
		ended <- true
		return true
	})
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-reached; cancel() }()
	if err := Push(ctx, p.root, "example/app", p.head, "update/issue", signedIn(account, "token-of-octo-dev"), nil); err != Unsent {
		t.Fatal(err)
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the connection went on without Git")
	}
	if left, _ := filepath.Glob(filepath.Join(os.TempDir(), "gaterook-push-*")); len(left) != 0 {
		t.Fatal(left)
	}
}

// The GitHub CLI puts off its end while it renews a sign-in. Whoever kills it then
// loses the sign-in.
func TestAStoppedPushLetsARenewalFinish(t *testing.T) {
	p := publish(t)
	dir := t.TempDir()
	p.Program("renewing", `trap '' TERM
echo > "$DIR/started"
until [ -e "$DIR/renewed" ]; do /bin/sleep 0.05; done
echo > "$DIR/kept"
`)
	until := func(name string) bool {
		for began := time.Now(); time.Since(began) < 10*time.Second; time.Sleep(10 * time.Millisecond) {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				return true
			}
		}
		return false
	}
	ctx, cancel := context.WithCancel(t.Context())
	go func() { until("started"); cancel() }()
	err := Push(ctx, p.root, "example/app", p.head, "update/issue", []string{"credential.https://github.com.helper=!\"$HELPER\""},
		[]string{"HELPER=" + filepath.Join(p.Bin, "renewing"), "DIR=" + dir})
	if _, e := os.Stat(filepath.Join(dir, "started")); err != Unsent || e != nil {
		t.Fatal(err, e)
	}
	if err := os.WriteFile(filepath.Join(dir, "renewed"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if !until("kept") {
		t.Fatal("the sign-in is lost")
	}
}

func TestPushShowsNoToken(t *testing.T) {
	p := publish(t)
	p.Accounts[account] = "another-token"
	err := Push(t.Context(), p.root, "example/app", p.head, "update/issue", []string{
		"credential.https://github.com.helper=!\"$HELPER\"", "credential.https://github.com.username=" + account,
	}, []string{"HELPER=" + p.helper("secret-from-the-helper")})
	if err == nil || strings.ContainsAny(err.Error(), " :/") || bytes.Contains([]byte(p.Pushes()), []byte("secret-from-the-helper")) {
		t.Fatal(err)
	}
}

// helper is a program that hands out a token, as the GitHub CLI does.
func (p *published) helper(token string) string {
	p.t.Helper()
	p.Program("helper", "[ \"$1\" != get ] || printf 'username="+account+"\\npassword="+token+"\\n'\n")
	return filepath.Join(p.Bin, "helper")
}
