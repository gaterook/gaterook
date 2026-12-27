package workspace

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// published is a run with reviewed work that is only on this computer. GitHub is
// a stand-in, and so is the GitHub CLI: it answers from what that GitHub has.
type published struct {
	*testing.T
	*gittest.Hub
	s                *Service
	run              *run
	root, bare, head string
}

const githubCLI = `
if [ "$1" = --version ]; then echo 'gh version 2.95.0 (2026-06-17)'; exit; fi
. "$(dirname "$0")/account"
if [ "$1" = auth ]; then
  [ "$2 $3" = 'git-credential get' ] || exit 0
  while IFS='=' read -r key value && [ -n "$key" ]; do [ "$key" != username ] || [ "$value" = "$login" ] || exit 1; done
  printf 'username=%s\npassword=%s\n' "$login" "$token"
  exit
fi
if [ "$1" = config ]; then [ -n "$login" ] && echo "$login"; exit; fi
method=$6
for path in "$@"; do :; done
path=${path%%[?]*}
on() { "$git" --git-dir="$bare" "$@" 2>/dev/null; }
say() { printf 'HTTP/2.0 200 OK\r\n\r\n%s' "$1"; exit; }
none() { printf 'HTTP/2.0 404 Not Found\r\n\r\n{}'; exit 1; }
side() { printf '{"ref":"%s","sha":"%s","repo":{"id":3,"full_name":"example/app"}}' "$1" "$(on rev-parse "refs/heads/$1")"; }
state=open base=main merged=false
[ ! -e "$bare/changed" ] || . "$bare/changed"
opened() { printf '{"number":15,"node_id":"PR_1","state":"%s","merged":%s,"title":"Work","body":"","draft":false,"user":{"id":5},"head":%s,"base":%s}' "$state" "$merged" "$(side update/safe123)" "$(side "$base")"; }
case "$method $path" in
"GET /user") say '{"id":5,"login":"'"$login"'"}';;
"GET /repos/example/app") say '{"id":3,"full_name":"example/app","permissions":{"push":true}}';;
"GET /repos/example/app/git/ref/heads/"*)
  name=${path#*/ref/heads/}
  sha=$(on rev-parse --verify "refs/heads/$name") || none
  say '{"ref":"refs/heads/'"$name"'","object":{"type":"commit","sha":"'"$sha"'"}}';;
"GET /repos/example/app/compare/"*)
  pair=${path#*/compare/}
  sha=$(on merge-base "${pair%...*}" "${pair#*...}") || none
  say '{"merge_base_commit":{"sha":"'"$sha"'"}}';;
"GET /repos/example/app/pulls") [ -e "$bare/opened" ] && [ "$state $base" = 'open main' ] && say "[$(opened)]"; say '[]';;
"POST /repos/example/app/pulls") cat > "$bare/opened"; say "$(opened)";;
"GET /repos/example/app/pulls/15") say "$(opened)";;
"PUT /repos/example/app/pulls/15/merge") echo 'state=closed merged=true' >> "$bare/changed"; say '{"merged":true}';;
esac
none
`

func publishedRun(t *testing.T) *published {
	t.Helper()
	gittest.Full(t)
	hub := gittest.GitHub(t)
	hub.Accounts["octo-dev"] = "token-of-octo-dev"
	s := runWorkspace(t)
	r, root, head := changedRun(t, s)
	p := &published{T: t, Hub: hub, s: s, run: r, root: root, bare: hub.Create("example/app"), head: head}
	hub.Git(root, "push", p.bare, "main")
	hub.Program("gh", githubCLI)
	p.signIn("octo-dev")
	if _, err := p.act("review.commit", map[string]any{"title": "Work"}); err != nil {
		t.Fatal(err)
	}
	return p
}

func (p *published) signIn(login string) {
	p.T.Helper()
	text := "login=" + login + " token=token-of-" + login + " bare='" + p.bare + "' git=/usr/bin/git\n"
	if err := os.WriteFile(filepath.Join(p.Bin, "account"), []byte(text), 0600); err != nil {
		p.T.Fatal(err)
	}
}

func (p *published) act(method string, input map[string]any) (any, error) {
	p.T.Helper()
	v, err := p.s.review(p.Context(), "review.diff", encodeRun(p.T, map[string]any{"id": p.run.ID}))
	if err != nil {
		p.T.Fatal(err)
	}
	input["id"], input["folder"], input["digest"] = p.run.ID, "one", v.(map[string]any)["diff"].(git.Diff).Digest
	return p.s.Handle(p.Context(), method, encodeRun(p.T, input))
}

func (p *published) preview() (string, trackers.PullPreview, error) {
	p.T.Helper()
	v, err := p.act("pull.preview", map[string]any{"title": "Work", "body": "", "draft": false})
	if err != nil {
		return "", trackers.PullPreview{}, err
	}
	return v.(map[string]any)["preview"].(string), v.(map[string]any)["pull"].(trackers.PullPreview), nil
}

// update previews later work for the pull request that the run already has.
func (p *published) update() (string, trackers.PullPreview, error) {
	p.T.Helper()
	v, err := p.act("pull.preview", map[string]any{"update": true})
	if err != nil {
		return "", trackers.PullPreview{}, err
	}
	return v.(map[string]any)["preview"].(string), v.(map[string]any)["pull"].(trackers.PullPreview), nil
}

// commit adds work to the run, as a later turn and a review do.
func (p *published) commit(title string) string {
	p.T.Helper()
	worktree := p.run.directories()[0]
	if err := os.WriteFile(filepath.Join(worktree, "work"), []byte(title), 0600); err != nil {
		p.T.Fatal(err)
	}
	if _, err := p.act("review.commit", map[string]any{"title": title}); err != nil {
		p.T.Fatal(err)
	}
	return p.Git(worktree, "rev-parse", "HEAD")
}

func (p *published) create(preview string, push bool) (any, error) {
	p.T.Helper()
	return p.act("pull.create", map[string]any{"preview": preview, "push": push})
}

// open pushes the reviewed work and opens the pull request 15 for it.
func (p *published) open() {
	p.T.Helper()
	id, _, err := p.preview()
	if err == nil {
		_, err = p.create(id, true)
	}
	if err != nil {
		p.T.Fatal(err)
	}
}

// says replaces what GitHub says about the pull request.
func (p *published) says(text string) {
	p.T.Helper()
	if err := os.WriteFile(filepath.Join(p.bare, "changed"), []byte(text), 0600); err != nil {
		p.T.Fatal(err)
	}
}

// shown reads the changes as the page does.
func (p *published) shown() reviewed {
	p.T.Helper()
	v, err := p.s.review(p.Context(), "review.diff", encodeRun(p.T, map[string]any{"id": p.run.ID}))
	if err != nil {
		p.T.Fatal(err)
	}
	return v.(map[string]any)["checkouts"].([]reviewed)[0]
}

func (p *published) read() trackers.PullPreview {
	p.T.Helper()
	v, err := p.s.Handle(p.Context(), "pull.read", encodeRun(p.T, map[string]any{"id": p.run.ID, "folder": "one"}))
	if err != nil {
		p.T.Fatal(err)
	}
	return v.(trackers.PullPreview)
}

// remote lists what GitHub has.
func (p *published) remote() string {
	return p.Git(p.bare, "for-each-ref", "--format=%(refname:short) %(objectname)")
}

func TestAPullRequestPushesTheReviewedBranch(t *testing.T) {
	p := publishedRun(t)
	worktree := p.run.directories()[0]
	head := p.Git(worktree, "rev-parse", "HEAD")
	before := p.remote()
	id, plan, err := p.preview()
	if err != nil || !plan.Push || plan.Number != 0 || plan.Earlier != 0 || plan.Account != "octo-dev" || plan.Scope != "example/app" || plan.Head != "update/safe123" || plan.HeadSHA != head {
		t.Fatal(plan, err)
	}
	// A window that did not ask about the push has no agreement to it.
	if _, err := p.create(id, false); !errors.Is(err, denied) || p.remote() != before {
		t.Fatal(err, p.remote())
	}
	p.Refuse(func(http.ResponseWriter, *http.Request) bool {
		if !p.s.trackersMu.TryLock() {
			t.Error("reading tasks waits for a push")
		} else {
			p.s.trackersMu.Unlock()
		}
		if _, _, err := p.s.reservePull(p.run.ID); !errors.Is(err, busy) {
			t.Error("the run can change during a push", err)
		}
		return false
	})
	v, err := p.create(id, true)
	if err != nil {
		t.Fatal(err)
	}
	if got := p.remote(); got != before+"\nupdate/safe123 "+head {
		t.Fatal(got)
	}
	answer, _ := json.Marshal(v)
	if pull := v.(trackers.PullPreview); pull.Number != 15 || pull.Push || stored(t, p.s, p.run.ID).Checkouts[0].Pull != 15 || strings.Contains(string(answer), "token") {
		t.Fatal(string(answer))
	}
	// The token went from one program to the other, and nowhere else.
	if strings.Contains(p.Pushes(), "token-of-octo-dev") {
		t.Fatal("Git was given the token")
	}
	// Later work goes to the same pull request.
	if err := os.WriteFile(filepath.Join(worktree, "work"), []byte("more"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := p.act("review.commit", map[string]any{"title": "More"}); err != nil {
		t.Fatal(err)
	}
	if id, plan, err = p.preview(); err != nil || !plan.Push || plan.Number != 15 {
		t.Fatal(plan, err)
	}
	if v, err = p.create(id, true); err != nil || v.(trackers.PullPreview).Number != 15 || !strings.HasSuffix(p.remote(), " "+p.Git(worktree, "rev-parse", "HEAD")) {
		t.Fatal(v, err, p.remote())
	}
}

func TestPullTargetBelongsToTheConfirmedPreview(t *testing.T) {
	p := publishedRun(t)
	const base = "release/1"
	p.Git(p.bare, "branch", base, "main")
	p.Git(p.root, "fetch", "--quiet", p.bare, "refs/heads/*:refs/remotes/origin/*")
	p.Git(p.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
	p.says("base=" + base + "\n")
	// Only the pull request picker includes branches that exist just on origin.
	options, err := p.s.Handle(t.Context(), "repository.branches", encodeRun(t, map[string]any{"id": "one", "pull": true}))
	if err != nil || !slices.Equal(options.(map[string][]string)["branches"], []string{"develop", "main", base, "update/safe123"}) {
		t.Fatal(options, err)
	}
	if slices.Contains(readBranches(t, p.s, "one").Branches, base) {
		t.Fatal("the pull target became a local branch")
	}
	preview := func() string {
		t.Helper()
		v, err := p.act("pull.preview", map[string]any{"title": "Work", "base": base})
		if err != nil {
			t.Fatal(err)
		}
		plan := v.(map[string]any)["pull"].(trackers.PullPreview)
		if plan.Base != base || plan.BaseSHA != p.Git(p.bare, "rev-parse", base) || !plan.Push || plan.Earlier != 0 {
			t.Fatal(plan)
		}
		return v.(map[string]any)["preview"].(string)
	}
	for _, name := range []string{"update/safe123", "../main", "develop"} {
		if _, err := p.act("pull.preview", map[string]any{"title": "Work", "base": name}); err == nil {
			t.Fatal("accepted source, unsafe or missing branch", name)
		}
	}
	id := preview()
	before := p.remote()
	if _, err := p.act("pull.create", map[string]any{"preview": id, "push": true, "base": "main"}); err != invalid || p.remote() != before {
		t.Fatal("changed the confirmed branch", err)
	}
	p.Git(p.bare, "update-ref", "refs/heads/"+base, p.Git(p.bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "later"))
	before = p.remote()
	if _, err := p.create(id, true); err == nil || err.Error() != "STALE" || p.remote() != before {
		t.Fatal("the selected branch moved", err)
	}
	if _, err := p.create(preview(), true); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(filepath.Join(p.bare, "opened"))
	var posted struct{ Base string }
	if err != nil || json.Unmarshal(body, &posted) != nil || posted.Base != base || p.shown().Base != "main" {
		t.Fatal("wrong pull target or changed review base", string(body), err)
	}
	if _, err := p.act("pull.preview", map[string]any{"update": true, "base": "main"}); err != invalid {
		t.Fatal("accepted a new target for an existing pull request", err)
	}
}

func TestLaterWorkGoesToThePullOfTheRun(t *testing.T) {
	p := publishedRun(t)
	first := p.Git(p.run.directories()[0], "rev-parse", "HEAD")
	base := p.remote()
	// Without a pull request there is nothing to update, and none is opened instead.
	if _, _, err := p.update(); err != denied || p.remote() != base {
		t.Fatal(err, p.remote())
	}
	id, _, err := p.preview()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.create(id, true); err != nil {
		t.Fatal(err)
	}
	has := func(name, head string) {
		t.Helper()
		if got := p.remote(); got != base+"\nupdate/safe123 "+head {
			t.Fatal(name, got)
		}
	}
	has("the first push", first)
	send := func(name, onto, head string) {
		t.Helper()
		id, plan, err := p.update()
		if err != nil || !plan.Push || !plan.Pushable || plan.Number != 15 || plan.Base != onto || plan.HeadSHA != head || plan.Earlier != 0 {
			t.Fatal(name, plan, err)
		}
		if _, err := p.create(id, false); err != denied {
			t.Fatal(name, "pushed without a question", err)
		}
		v, err := p.create(id, true)
		if err != nil {
			t.Fatal(name, err)
		}
		if pull := v.(trackers.PullPreview); pull.Number != 15 || pull.HeadSHA != head || pull.Push || pull.State != "open" {
			t.Fatal(name, pull)
		}
		has(name, head)
	}
	ahead := func(name string, want bool) {
		t.Helper()
		if pull := p.read(); pull.Ahead != want {
			t.Fatal(name, pull)
		}
	}
	ahead("the first push", false)
	second := p.commit("second")
	ahead("a commit that is only here", false)
	send("later work", "main", second)
	// GitHub merged the base into the branch, so the run has nothing to send until it has that too.
	merged := p.Git(p.bare, "commit-tree", second+"^{tree}", "-p", second, "-p", "main", "-m", "theirs")
	p.Git(p.bare, "update-ref", "refs/heads/update/safe123", merged)
	ahead("a commit that is only on GitHub", true)
	if _, _, err := p.update(); err != git.Diverged {
		t.Fatal(err)
	}
	p.commit("beside it")
	ahead("commits on both sides", true)
	worktree := p.run.directories()[0]
	p.Git(worktree, "fetch", "--quiet", p.bare, "update/safe123")
	p.Git(worktree, "reset", "--quiet", "--hard", "HEAD~1")
	p.Git(worktree, "merge", "--quiet", "--ff-only", "FETCH_HEAD")
	ahead("the run has it now", false)
	second = merged
	// GitHub has everything, so nothing is left to ask.
	if _, plan, err := p.update(); err != nil || plan.Push || plan.HeadSHA != second {
		t.Fatal(plan, err)
	}
	// Somebody gave the pull request another base on GitHub.
	p.Git(p.bare, "branch", "develop", "main")
	base = strings.TrimSuffix(p.remote(), "\nupdate/safe123 "+second)
	p.says("base=develop\n")
	third := p.commit("third")
	send("another base", "develop", third)
	// A file that is not committed stays here, and so does the commit under it.
	fourth := p.commit("fourth")
	loose := filepath.Join(worktree, "loose")
	if err := os.WriteFile(loose, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := p.update(); err != stale {
		t.Fatal(err)
	}
	if err := os.Remove(loose); err != nil {
		t.Fatal(err)
	}
	// Nor does a pull request that was closed get more, not even with an earlier consent.
	id, plan, err := p.update()
	if err != nil || plan.HeadSHA != fourth {
		t.Fatal(plan, err)
	}
	p.says("state=closed\n")
	if _, err := p.create(id, true); err == nil || err.Error() != "CONFLICT" {
		t.Fatal(err)
	}
	if _, _, err := p.update(); err == nil || err.Error() != "CONFLICT" {
		t.Fatal(err)
	}
	has("closed", third)
	// The work can still have a new one, which is another question.
	if _, plan, err := p.preview(); err != nil || plan.Number != 0 || !plan.Push || plan.Base != "main" {
		t.Fatal(plan, err)
	}
}

func TestAPushStopsWhenSomethingChanged(t *testing.T) {
	p := publishedRun(t)
	worktree := p.run.directories()[0]
	before := p.remote()
	attempt := func(name string, want string, change func()) {
		t.Helper()
		id, plan, err := p.preview()
		if err != nil || !plan.Push {
			t.Fatal(name, plan, err)
		}
		change()
		if _, err := p.create(id, true); err == nil || err.Error() != want {
			t.Fatal(name, err)
		}
		if got := p.remote(); got != before {
			t.Fatal(name, got)
		}
	}
	attempt("a new file", "STALE", func() {
		if err := os.WriteFile(filepath.Join(worktree, "more"), nil, 0600); err != nil {
			t.Fatal(err)
		}
	})
	if err := os.Remove(filepath.Join(worktree, "more")); err != nil {
		t.Fatal(err)
	}
	attempt("a new commit", "STALE", func() { p.Git(worktree, "commit", "--allow-empty", "-m", "later") })
	attempt("another repository", "STALE", func() { p.Git(p.root, "config", "remote.origin.url", "https://github.com/somebody/app.git") })
	p.Git(p.root, "config", "remote.origin.url", "git@github.com:example/app.git")
	attempt("another account", "GITHUB_SIGN_IN", func() {
		// The account answers for the API, and somebody else signs in before the push.
		p.Program("gh", strings.Replace(githubCLI, `. "$(dirname "$0")/account"`, `. "$(dirname "$0")/account"
[ "$1" != auth ] || login=somebody-else`, 1))
	})
	p.Program("gh", githubCLI)
	attempt("GitHub refuses", "PUSH_REFUSED", func() {
		if err := os.WriteFile(filepath.Join(p.bare, "hooks", "pre-receive"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
			t.Fatal(err)
		}
	})
	if err := os.Remove(filepath.Join(p.bare, "hooks", "pre-receive")); err != nil {
		t.Fatal(err)
	}
	attempt("GitHub limits", "RATE_LIMITED", func() {
		p.Refuse(func(w http.ResponseWriter, r *http.Request) bool { http.Error(w, "", 429); return true })
	})
	p.Refuse(nil)
	attempt("somebody else pushed", "BRANCH_DIVERGED", func() {
		p.Git(p.bare, "branch", "update/safe123", p.Git(p.bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "theirs"))
		before = p.remote()
	})
	if _, _, err := p.preview(); err != git.Diverged {
		t.Fatal(err)
	}
}

// The base on this computer can have work that nobody pushed. It would go along.
func TestAPushSaysWhatElseGoesAlong(t *testing.T) {
	p := publishedRun(t)
	worktree := p.run.directories()[0]
	first := p.Git(p.root, "rev-list", "--max-parents=0", "main")
	// The run starts from two commits that only this computer has.
	p.Git(p.root, "commit", "--allow-empty", "-m", "one")
	p.Git(p.root, "commit", "--allow-empty", "-m", "two")
	local := p.Git(p.root, "rev-parse", "main")
	p.Git(worktree, "rebase", "--quiet", "main")
	change(t, p.s, func(st *state) {
		r := st.find(p.run.ID)
		r.Grants[0].BaseSHA = local
	})
	earlier := func(name string, want int) {
		t.Helper()
		if _, plan, err := p.preview(); err != nil || !plan.Push || plan.Earlier != want {
			t.Fatal(name, plan, err)
		}
	}
	earlier("GitHub's base is here", 2)
	// GitHub went on, and nothing here has its newest commit.
	p.Git(p.bare, "update-ref", "refs/heads/main", p.Git(p.bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "theirs"))
	earlier("nothing tells how the work continues GitHub's base", 3)
	p.Git(p.root, "update-ref", "refs/remotes/origin/main", first)
	earlier("GitHub knows the commit of the last fetch", 2)
	// The repository can claim to have fetched anything. GitHub has the last word.
	p.Git(p.root, "update-ref", "refs/remotes/origin/main", local)
	earlier("GitHub does not know that commit", 3)
	// An open pull request has them already, and gets the ones in between.
	p.Git(p.root, "push", p.bare, local+":refs/heads/update/safe123")
	if err := os.WriteFile(filepath.Join(p.bare, "opened"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	earlier("the branch is on GitHub in part", 2)
	// The run takes that pull request once the person agrees to the push.
	if number := stored(t, p.s, p.run.ID).Checkouts[0].Pull; number != 0 {
		t.Fatal(number)
	}
}

// A merge on this computer ends the work, and GitHub does not have it. A pull request can
// still bring it there for a review.
func TestMergedWorkCanGetAPullRequest(t *testing.T) {
	p := publishedRun(t)
	head := p.Git(p.run.directories()[0], "rev-parse", "HEAD")
	p.Git(p.root, "merge", "--no-ff", "--quiet", "-m", "by hand", "update/safe123")
	if row := p.shown(); !row.Done || !row.Unpushed || !row.GitHub || stored(t, p.s, p.run.ID).Status != "Merged" {
		t.Fatal("a local merge", row)
	}
	id, plan, err := p.preview()
	if err != nil || !plan.Push || plan.Number != 0 || plan.Base != "main" || plan.HeadSHA != head || plan.Earlier != 0 {
		t.Fatal(plan, err)
	}
	if _, err := p.create(id, true); err != nil {
		t.Fatal(err)
	}
	r := stored(t, p.s, p.run.ID)
	if r.Status != "Merged" || r.Checkouts[0].Pull != 15 || !strings.Contains(p.remote(), "update/safe123 "+head) {
		t.Fatal(r.Status, r.Checkouts[0].Pull, p.remote())
	}
	if pull := p.read(); pull.State != "open" || pull.Number != 15 {
		t.Fatal(pull)
	}
}
