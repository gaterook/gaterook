package workspace

import (
	"os"
	"path/filepath"
	"testing"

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

// Where GitHub takes part, work in a branch on this computer has not arrived.
func TestALocalMergeWaitsForGitHub(t *testing.T) {
	p := publishedRun(t)
	merge := func(target string) {
		t.Helper()
		if _, err := p.act("review.execute", map[string]any{"target": target}); err != nil {
			t.Fatal(err)
		}
	}
	merge("main")
	p.is("a local merge", "In review", false, false)
	// This is what a push of the branch leaves behind.
	p.Git(p.root, "update-ref", "refs/remotes/origin/main", "main")
	p.is("a push of main", "Merged", false, true)

	p.commit("more")
	merge("main")
	p.is("a merge after the push", "In review", false, false)
	// Without an account a merge on this computer is all there is.
	p.signIn("")
	if row := p.shown(); row.GitHub || !row.Done || stored(t, p.s, p.run.ID).Status != "Merged" {
		t.Fatal("signed out", row)
	}
	// A new account does not open the run again. Its next work does.
	p.signIn("octo-dev")
	p.is("signed in later", "Merged", false, false)
	p.commit("last")
	p.is("new work", "In review", false, false)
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
