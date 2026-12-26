package workspace

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// is checks the status of the run and what the page learns about its work.
func (p *published) is(name, status string, landed, done bool) {
	p.T.Helper()
	row := p.shown()
	if got := stored(p.T, p.s, p.run.ID).Status; got != status || row.Landed != landed || row.Done != done || !row.GitHub {
		p.T.Fatal(name, got, row.Landed, row.Done, row.GitHub)
	}
}

// Whoever merges the pull request, the run ends with it.
func TestAMergeOnGitHubEndsTheRun(t *testing.T) {
	p := publishedRun(t)
	worktree := p.run.directories()[0]
	head := p.Git(worktree, "rev-parse", "HEAD")
	p.open()
	if pull := p.read(); pull.State != "open" || pull.Landed != "" {
		t.Fatal(pull)
	}
	p.is("an open pull request", "In review", false, false)
	before := stored(t, p.s, p.run.ID)
	p.says("state=closed merged=true\n")
	if pull := p.read(); pull.State != "merged" || pull.Landed != head {
		t.Fatal(pull)
	}
	p.is("a merge on GitHub", "Merged", true, true)
	// Only looking at the run found it, so nothing of the person gets out of date.
	if now := stored(t, p.s, p.run.ID); now.Revision != before.Revision || !now.Updated.Equal(before.Updated) {
		t.Fatal(now.Revision, now.Updated)
	}

	loose := filepath.Join(worktree, "loose")
	if err := os.WriteFile(loose, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if row := p.shown(); row.Landed || row.Done || p.s.outcome(t.Context(), p.run.ID) != "In review" {
		t.Fatal("a merge has a file that nobody committed", row)
	}
	if err := os.Remove(loose); err != nil {
		t.Fatal(err)
	}
	if status := p.s.outcome(t.Context(), p.run.ID); status != "Merged" {
		t.Fatal("a turn without changes", status)
	}
	// The merge does not have what comes after it, however often somebody looks.
	p.commit("later")
	p.is("later work", "In review", false, false)
	if pull := p.read(); pull.Landed != head {
		t.Fatal(pull)
	}
	p.is("later work", "In review", false, false)
}

func TestAMergeCountsWithWhatGitHubAdded(t *testing.T) {
	p := publishedRun(t)
	head := p.Git(p.run.directories()[0], "rev-parse", "HEAD")
	p.open()
	theirs := p.Git(p.bare, "commit-tree", head+"^{tree}", "-p", head, "-p", "main", "-m", "theirs")
	p.Git(p.bare, "update-ref", "refs/heads/update/safe123", theirs)
	p.says("state=closed merged=true\n")
	if pull := p.read(); pull.HeadSHA != theirs || pull.Landed != head {
		t.Fatal(pull)
	}
	p.is("a branch that GitHub updated", "Merged", true, true)
}

func TestAMergeWithoutTheLastCommitEndsNothing(t *testing.T) {
	p := publishedRun(t)
	head := p.Git(p.run.directories()[0], "rev-parse", "HEAD")
	p.open()
	p.commit("only here")
	p.says("state=closed merged=true\n")
	if pull := p.read(); pull.State != "merged" || pull.Landed != head {
		t.Fatal(pull)
	}
	p.is("a commit that GitHub never got", "In review", false, false)
}

func TestTheMergeOfAPersonEndsTheRun(t *testing.T) {
	p := publishedRun(t)
	head := p.Git(p.run.directories()[0], "rev-parse", "HEAD")
	p.open()
	before := stored(t, p.s, p.run.ID).Updated
	merge := map[string]any{"id": p.run.ID, "folder": "one", "number": 15, "headSHA": head, "base": "main", "method": "merge"}
	if v, err := p.s.Handle(t.Context(), "pull.merge", encodeRun(t, merge)); err != nil || v.(trackers.PullPreview).Landed != head {
		t.Fatal(v, err)
	}
	if now := stored(t, p.s, p.run.ID); now.Status != "Merged" || !now.Updated.After(before) || p.s.publishing[p.run.ID] {
		t.Fatal(now.Status, now.Updated)
	}
	p.is("a merge in GateRook", "Merged", true, true)
}

// A working agent keeps its status. The end of its turn counts the merge.
func TestAMergeWaitsForTheAgent(t *testing.T) {
	p := publishedRun(t)
	p.open()
	p.s.turns[p.run.ID] = &turn{}
	change(t, p.s, func(st *state) { st.find(p.run.ID).Status = "Running" })
	p.says("state=closed merged=true\n")
	p.read()
	if status := stored(t, p.s, p.run.ID).Status; status != "Running" {
		t.Fatal(status)
	}
	delete(p.s.turns, p.run.ID)
	if status := p.s.outcome(t.Context(), p.run.ID); status != "Merged" {
		t.Fatal(status)
	}
}

// Somebody can merge the work while its agent tests it. The end of the test counts that,
// however it ends.
func TestAMergeDuringATestEndsTheRun(t *testing.T) {
	for _, stops := range []bool{false, true} {
		p := publishedRun(t)
		p.open()
		change(t, p.s, func(st *state) {
			st.Connected["codex"], st.Bindings["codex"] = true, "codex account"
			r := st.find(p.run.ID)
			r.Agent, r.Mode, r.Binding = "codex", "manual", "codex account"
		})
		began, end := make(chan agents.Request), make(chan struct{})
		play := func(ctx context.Context, req agents.Request, _ func(agents.Event)) error {
			began <- req
			select {
			case <-end:
			case <-ctx.Done():
			}
			return ctx.Err()
		}
		set, err := p.s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": p.run.ID}))
		if err != nil {
			t.Fatal(err)
		}
		start := map[string]any{"id": p.run.ID, "revision": stored(t, p.s, p.run.ID).Revision, "environment": onDev, "digest": set.(map[string]any)["diff"].(git.Diff).Digest, "checks": []string{"It works"}}
		if _, err := p.s.direct(t.Context(), "check.start", encodeRun(t, start), oneModel("codex account"), play); err != nil {
			t.Fatal(err)
		}
		<-began
		p.says("state=closed merged=true\n")
		p.read()
		now := stored(t, p.s, p.run.ID)
		if now.Status != "Running" {
			t.Fatal(now.Status)
		}
		if stops {
			if _, err := p.s.stopTest(encodeRun(t, map[string]any{"id": p.run.ID, "revision": now.Revision})); err != nil {
				t.Fatal(err)
			}
		} else {
			close(end)
		}
		p.s.jobs.Wait()
		if now := stored(t, p.s, p.run.ID); now.Status != "Merged" || now.Tests[onDev].State == running {
			t.Fatal(stops, now.Status, now.Tests[onDev])
		}
	}
}

// All runs need the lock, and the GitHub CLI can take seconds to answer.
func TestNobodyWaitsForTheGitHubCLI(t *testing.T) {
	p := publishedRun(t)
	if err := os.WriteFile(filepath.Join(p.run.directories()[0], "work"), []byte("more"), 0600); err != nil {
		t.Fatal(err)
	}
	set, err := p.s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": p.run.ID}))
	if err != nil {
		t.Fatal(err)
	}
	p.Program("gh", strings.Replace(githubCLI, `if [ "$1" = config ]; then`, `if [ "$1" = config ]; then touch "$bare/asked"; while [ ! -e "$bare/go" ]; do sleep 0.01; done; `, 1))
	saved := make(chan error)
	go func() {
		_, err := p.s.review(t.Context(), "review.commit", encodeRun(t, map[string]any{"id": p.run.ID, "folder": "one", "digest": set.(map[string]any)["diff"].(git.Diff).Digest, "title": "More"}))
		saved <- err
	}()
	for asked := false; !asked; time.Sleep(time.Millisecond) {
		_, err := os.Stat(filepath.Join(p.bare, "asked"))
		asked = err == nil
	}
	if !p.s.mu.TryLock() {
		t.Error("the workspace waits for the GitHub CLI")
	} else {
		p.s.mu.Unlock()
	}
	if err := os.WriteFile(filepath.Join(p.bare, "go"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-saved; err != nil {
		t.Fatal(err)
	}
}

// A merge into a branch on this computer ends the run. That GitHub lacks it is said beside it.
func TestALocalMergeEndsTheRun(t *testing.T) {
	p := publishedRun(t)
	mergeApp(t, p.s, p.run.ID, "antigravity")
	is := func(name, status string, done, unpushed bool) {
		t.Helper()
		p.is(name, status, false, done)
		if row := p.shown(); row.Unpushed != unpushed {
			t.Fatal(name, "unpushed", row.Unpushed)
		}
	}
	merge := func(target string) {
		t.Helper()
		if _, err := p.act("review.execute", map[string]any{"target": target}); err != nil {
			t.Fatal(err)
		}
	}
	merge("main")
	is("a local merge", "Merged", true, true)
	// This is what a push of the branch leaves behind.
	p.Git(p.root, "update-ref", "refs/remotes/origin/main", "main")
	is("a push of main", "Merged", true, false)

	p.commit("more")
	merge("main")
	is("a merge after the push", "Merged", true, true)
	// Without an account nobody asks what GitHub has.
	p.signIn("")
	if row := p.shown(); row.GitHub || row.Unpushed || !row.Done || stored(t, p.s, p.run.ID).Status != "Merged" {
		t.Fatal("signed out", row)
	}
}

// The agent or the developer can merge the work without the button of the app.
func TestAMergeInATerminalEndsTheRun(t *testing.T) {
	p := publishedRun(t)
	branch, worktree := p.run.Checkouts[0].Branch, p.run.directories()[0]
	p.is("before", "In review", false, false)
	p.Git(p.root, "merge", "--no-ff", "-m", "by hand", branch)
	p.is("a merge by hand", "Merged", false, true)
	if c := stored(t, p.s, p.run.ID).Checkouts[0]; !c.Merged || !c.held() {
		t.Fatal("the run did not learn it", c)
	}
	// Files that nobody has committed are work that the merge does not have.
	if err := os.WriteFile(filepath.Join(worktree, "later.txt"), []byte("later"), 0o600); err != nil {
		t.Fatal(err)
	}
	if row := p.shown(); row.Done {
		t.Fatal("later work counts as merged", row)
	}
}

// An agent that merges can leave the worktree on the merge, without the branch of the run.
func TestAMovedWorktreeTellsWhereItsWorkWent(t *testing.T) {
	p := publishedRun(t)
	branch, worktree := p.run.Checkouts[0].Branch, p.run.directories()[0]
	p.Git(worktree, "checkout", "-q", "--detach")
	if _, err := p.s.review(t.Context(), "review.diff", []byte(`{"id":"`+p.run.ID+`"}`)); err == nil {
		t.Fatal("work that is nowhere else must not count as merged")
	}
	p.Git(p.root, "merge", "--no-ff", "-m", "by the agent", branch)
	p.Git(worktree, "checkout", "-q", "--detach", "main")
	if row := p.shown(); !row.Done || !row.Merged || stored(t, p.s, p.run.ID).Status != "Merged" {
		t.Fatal("the merge was not found", row)
	}
}

func TestAnAccountOfTheSettingsCounts(t *testing.T) {
	p := publishedRun(t)
	p.signIn("")
	connected := func(b trackers.Binding) bool {
		t.Helper()
		var old []trackers.Binding
		rev, err := p.s.DB.Get("bindings", &old)
		if err == nil {
			err = p.s.DB.Put("bindings", rev, []trackers.Binding{b})
		}
		if err != nil {
			t.Fatal(err)
		}
		return p.shown().GitHub
	}
	account := trackers.Binding{Account: trackers.Account{Provider: "github", Scopes: []string{"example/app"}}}
	if !connected(account) {
		t.Fatal("an account of this repository")
	}
	for name, change := range map[string]func(*trackers.Binding){
		"another repository": func(b *trackers.Binding) { b.Scopes = []string{"example/other"} },
		"an unconfirmed one": func(b *trackers.Binding) { b.Pending = true },
		"Jira":               func(b *trackers.Binding) { b.Provider = "jira" },
	} {
		other := account
		change(&other)
		if connected(other) {
			t.Fatal(name)
		}
	}
}

func TestARunEndsWithItsLastRepository(t *testing.T) {
	w := startedRun(t)
	heads := map[string]string{}
	for i, id := range []string{"one", "two"} {
		dir := w.run().Grants[i].Directory
		w.write(dir, id)
		w.git(dir, "add", id)
		w.git(dir, "commit", "-q", "-m", "work")
		heads[id] = w.git(dir, "rev-parse", "HEAD")
	}
	land := func(folder, commit, want string) {
		t.Helper()
		w.s.land(t.Context(), "RUN", folder, commit, false)
		if status := w.run().Status; status != want || w.s.outcome(t.Context(), "RUN") != want {
			t.Fatal(folder, status)
		}
	}
	rows := func(want string) {
		t.Helper()
		v, err := w.review("")
		if err != nil {
			t.Fatal(err)
		}
		if got := named(v["checkouts"].([]reviewed), func(r reviewed) string { return r.ID }); got != want {
			t.Fatal(got)
		}
	}
	land("one", heads["one"], "In review")
	land("elsewhere", heads["two"], "In review")
	// Its work counts until it is merged, also after it left the run.
	w.must(w.rows("one"))
	rows("one two")
	land("two", heads["one"], "In review")
	land("two", heads["two"], "Merged")
	rows("one")
	w.must(w.rows("one", "two"))
	rows("one two")
	if r := w.run(); r.Status != "Merged" || r.Grants[1].Landed != heads["two"] {
		t.Fatal("the merge is lost with the return of the repository", r.Status)
	}
}
