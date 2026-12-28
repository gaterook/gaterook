package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/grai"
	"github.com/gaterook/gaterook/backend/internal/programs"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

func runWorkspace(t *testing.T) *Service {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(root, "test", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s := &Service{Root: root, DB: db, Ctx: t.Context()}
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	return s
}

func setupRepository(t *testing.T) (string, string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-b", "main"}, {"config", "user.name", "Test"}, {"config", "user.email", "test@example.org"}, {"commit", "--allow-empty", "-m", "base"}} {
		cmd := exec.CommandContext(t.Context(), "/usr/bin/git", args...)
		cmd.Dir = root
		cmd.Env = []string{"PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull}
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
	}
	info, err := git.Inspect(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	return root, info.Head
}

func encodeRun(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRunFolderGrantsAndReview(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	one, h1 := setupRepository(t)
	two, h2 := setupRepository(t)
	repo1, err := git.Inspect(ctx, one)
	if err != nil {
		t.Fatal(err)
	}
	st.Roots["one"] = folder{Path: one, Name: "One", Identity: repo1.Identity()}
	repo2, err := git.Inspect(ctx, two)
	if err != nil {
		t.Fatal(err)
	}
	st.Roots["two"] = folder{Path: two, Name: "Two", Identity: repo2.Identity()}
	st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{"one", "two"}}}
	newRun := func() *run {
		return &run{summary: summary{ID: "safe123", Project: "project", Revision: 1, Status: "In review"}}
	}
	a := selection{ID: "one", Base: "main", Head: h1}
	b := selection{ID: "two", Base: "main", Head: h2, Direct: true}
	valid := command{Project: "project", ProjectRevision: 1, DirectConfirmed: true, Checkouts: []selection{a, b}}
	for _, bad := range []command{
		{Checkouts: []selection{a}},
		{Project: "project", ProjectRevision: 1, Checkouts: []selection{a, b}},
		{Project: "project", ProjectRevision: 1, Checkouts: []selection{a, a}},
		{Project: "project", ProjectRevision: 1, Checkouts: []selection{b, a}, DirectConfirmed: true},
		{Project: "project", ProjectRevision: 1, Checkouts: []selection{a, {ID: "two", Base: "main", Head: "stale"}}},
		{Project: "project", ProjectRevision: 1, Checkouts: []selection{a, {ID: "external", Base: "main", Head: h2}}},
	} {
		if err := s.prepare(ctx, st, newRun(), bad); err == nil {
			t.Fatal("unverified launch", bad)
		}
		if _, e := os.Lstat(filepath.Join(s.Root, "checkouts")); !os.IsNotExist(e) {
			t.Fatal("partial worktree created", e)
		}
	}
	r := newRun()
	if err := s.prepare(ctx, st, r, valid); err != nil {
		t.Fatal(err)
	}
	dirs := r.directories()
	if len(dirs) != 2 || dirs[0] == one || dirs[1] != two || !r.Checkouts[1].Direct || r.Checkouts[0].Branch != "update/safe123" || r.Branch != r.Checkouts[0].Branch {
		t.Fatal(r.summary, dirs)
	}
	for _, path := range []string{one, two, s.Root} {
		if strings.Contains(string(encodeRun(t, r.summary)), path) {
			t.Fatal("private path in summary")
		}
	}
	st.Runs = append(st.Runs, *r)
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	if err := s.resume(ctx, st, r); err != nil {
		t.Fatal("rejected valid resume", err)
	}
	if _, _, err := s.reservePull(r.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.reservePull(r.ID); !errors.Is(err, busy) {
		t.Fatal("duplicate reservation", err)
	}
	if _, err := s.Handle(ctx, "run.send", encodeRun(t, map[string]any{"id": r.ID})); !errors.Is(err, busy) {
		t.Fatal("run.send while publishing", err)
	}
	for _, method := range []string{"review.diff", "review.commit"} {
		waiting, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
		_, err := s.Handle(waiting, method, encodeRun(t, map[string]any{"id": r.ID}))
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(method, "did not wait for publication", err)
		}
	}
	s.release(r.ID)
	s.turns[r.ID] = &turn{}
	concurrent := newRun()
	concurrent.ID = "another"
	if err := s.prepare(ctx, st, concurrent, valid); !errors.Is(err, busy) {
		t.Fatal("concurrent direct writer", err)
	}
	delete(s.turns, r.ID)
	review := func(folder string) map[string]any {
		t.Helper()
		result, err := s.review(ctx, "review.diff", encodeRun(t, map[string]any{"id": r.ID, "folder": folder}))
		if err != nil {
			t.Fatal(err)
		}
		return result.(map[string]any)
	}
	result := review("")
	first := result["diff"].(git.Diff)
	if result["folder"] != "one" || len(result["checkouts"].([]reviewed)) != 2 {
		t.Fatal(result)
	}
	passTest(t, s, r.ID)
	result = review("two")
	if result["folder"] != "two" || !slices.Equal(result["tested"].([]string), []string{onDev}) || first.Digest == result["diff"].(git.Diff).Digest {
		t.Fatal("test or selection binding", result)
	}
	if err := os.WriteFile(filepath.Join(two, "change"), []byte("secondary edits"), 0600); err != nil {
		t.Fatal(err)
	}
	result = review("one")
	if len(result["tested"].([]string)) != 0 || result["diff"].(git.Diff).Digest == first.Digest {
		t.Fatal("secondary change did not invalidate review", result)
	}
	start := func(digest string) error {
		_, _, err := s.startTest(ctx, encodeRun(t, map[string]any{"id": r.ID, "revision": 1, "environment": onDev, "folder": "one", "digest": digest, "checks": []string{"It works"}}))
		return err
	}
	for title, digest := range map[string]string{"stale": first.Digest, "another folder": review("two")["diff"].(git.Diff).Digest} {
		if err := start(digest); !errors.Is(err, stale) {
			t.Fatal("tests other work than the page showed:", title, err)
		}
	}
	if err := start(result["diff"].(git.Diff).Digest); err != nil {
		t.Fatal("the content that was read again", err)
	}
	// The agent reads the files itself, so it can also test what the page cannot show.
	picture := filepath.Join(two, "picture")
	if err := os.WriteFile(picture, []byte{0}, 0600); err != nil {
		t.Fatal(err)
	}
	if err := start(result["diff"].(git.Diff).Digest); !errors.Is(err, stale) {
		t.Fatal("a picture that came later", err)
	}
	if err := start(review("one")["diff"].(git.Diff).Digest); err != nil {
		t.Fatal("a picture", err)
	}
	if err := os.Remove(picture); err != nil {
		t.Fatal(err)
	}
	direct := review("two")["diff"].(git.Diff)
	if !strings.Contains(direct.Patch, "secondary edits") {
		t.Fatal("wrong folder", direct)
	}
	if _, err := s.review(ctx, "review.commit", encodeRun(t, map[string]any{"id": r.ID, "folder": "two", "digest": direct.Digest, "title": "Unexpected"})); err == nil {
		t.Fatal("commit in direct checkout")
	}
	// A waiting agent's work can be read. Nothing can act on it until the turn ends.
	s.turns[r.ID] = &turn{}
	for status, readable := range map[string]bool{"Running": false, "Needs you": true} {
		saved, n, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		saved.find(r.ID).Status = status
		if err := s.DB.Put("state", n, saved); err != nil {
			t.Fatal(err)
		}
		if _, err := s.review(ctx, "review.diff", encodeRun(t, map[string]any{"id": r.ID, "folder": "two"})); (err == nil) != readable {
			t.Fatal(status, err)
		}
		if _, err := s.review(ctx, "review.commit", encodeRun(t, map[string]any{"id": r.ID, "folder": "two", "digest": direct.Digest})); !errors.Is(err, busy) {
			t.Fatal("review.commit", status, err)
		}
		if _, err := s.Handle(ctx, "run.merge", encodeRun(t, map[string]any{"id": r.ID, "revision": 1, "targets": map[string]string{"one": "main"}})); !errors.Is(err, busy) {
			t.Fatal("run.merge", status, err)
		}
		if _, err := s.Handle(ctx, "check.start", encodeRun(t, map[string]any{"id": r.ID, "revision": 1, "environment": onDev, "folder": "two", "digest": direct.Digest, "checks": []string{"It works"}})); !errors.Is(err, busy) {
			t.Fatal("check.start", status, err)
		}
	}
	delete(s.turns, r.ID)
	delete(st.Roots, "two")
	if err := s.resume(ctx, st, r); err == nil {
		t.Fatal("revoked folder grant")
	}
}

// changedRun prepares a run in a worktree of its own repository and leaves one
// changed file there. The repository also has the branch develop.
func changedRun(t *testing.T, s *Service) (r *run, root, head string) {
	t.Helper()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	root, head = setupRepository(t)
	repo, err := git.Inspect(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"branch", "develop"}, {"remote", "add", "origin", "https://github.com/example/app.git"}} {
		cmd := exec.CommandContext(t.Context(), "/usr/bin/git", args...)
		cmd.Dir = root
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
	}
	st.Roots["one"] = folder{Path: root, Name: "One", Identity: repo.Identity()}
	st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{"one"}}}
	r = &run{summary: summary{ID: "safe123", Project: "project", Revision: 1, Status: "In review"}}
	if err := s.prepare(t.Context(), st, r, command{Project: "project", ProjectRevision: 1, Checkouts: []selection{{ID: "one", Base: "main", Head: head}}}); err != nil {
		t.Fatal(err)
	}
	st.Runs = append(st.Runs, *r)
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(r.directories()[0], "work"), []byte("done"), 0600); err != nil {
		t.Fatal(err)
	}
	return r, root, head
}

// change edits the stored state directly.
func change(t *testing.T, s *Service, edit func(*state)) {
	t.Helper()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	edit(st)
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
}

func stored(t *testing.T, s *Service, id string) *run {
	t.Helper()
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	return st.find(id)
}

// The page names a run and a folder. Everything that selects a pull request
// comes from the run's own record.
func TestOpenedPullBelongsToItsRun(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	if scope, err := git.GitHubScope(t.Context(), root); err != nil || scope != "example/app" {
		t.Fatal(scope, err)
	}
	call := func(method string, input map[string]any) error {
		t.Helper()
		if input["id"] == nil {
			input["id"] = r.ID
		}
		if input["folder"] == nil {
			input["folder"] = "one"
		}
		_, err := s.Handle(t.Context(), method, encodeRun(t, input))
		return err
	}
	expect := func(what string, want, got error) {
		t.Helper()
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatal(what, got)
		}
	}
	confirmed := func() map[string]any {
		repo, err := git.Inspect(t.Context(), r.directories()[0])
		if err != nil {
			t.Fatal(err)
		}
		return map[string]any{"number": 15, "headSHA": repo.Head, "base": "main", "method": "merge"}
	}
	actions := []string{"pull.merge", "pull.draft"}
	for _, method := range append(actions, "pull.read") {
		expect(method+" without a pull request", denied, call(method, confirmed()))
	}
	before := stored(t, s, r.ID).Revision
	s.recordPull(r.ID, "one", 15)
	s.recordPull(r.ID, "one", 0)
	s.recordPull(r.ID, "other", 16)
	s.recordPull("other", "one", 16)
	if kept := stored(t, s, r.ID); kept.Checkouts[0].Pull != 15 || kept.Revision != before {
		t.Fatal(kept.summary)
	}
	if !strings.Contains(string(encodeRun(t, stored(t, s, r.ID).summary)), `"pull":15`) {
		t.Fatal("the page does not learn about the pull request")
	}
	for _, method := range actions {
		// The folder has work that nobody committed, so no commit was reviewed.
		expect(method+" with uncommitted work", stale, call(method, confirmed()))
	}
	cmd := exec.CommandContext(t.Context(), "/usr/bin/git", "commit", "-q", "-a", "-m", "Work")
	add := exec.CommandContext(t.Context(), "/usr/bin/git", "add", "-A")
	for _, c := range []*exec.Cmd{add, cmd} {
		c.Dir = r.directories()[0]
		if err := c.Run(); err != nil {
			t.Fatal(err)
		}
	}
	for _, method := range actions {
		// There is no GitHub CLI: a call that passes every local check ends here,
		// before GateRook contacts GitHub.
		expect(method, programs.Missing("gh"), call(method, confirmed()))
		other := confirmed()
		other["number"] = 16
		expect(method+" of another pull request", stale, call(method, other))
		older := confirmed()
		older["headSHA"] = strings.Repeat("a", 40)
		expect(method+" of another commit", stale, call(method, older))
		outside := confirmed()
		outside["folder"] = "other"
		expect(method+" of another folder", denied, call(method, outside))
		outside = confirmed()
		outside["id"] = "other"
		expect(method+" of another run", denied, call(method, outside))
		scoped := confirmed()
		scoped["scope"] = "example/other"
		expect(method+" with a repository from the page", invalid, call(method, scoped))
		s.turns[r.ID] = &turn{}
		expect(method+" while the agent works", busy, call(method, confirmed()))
		delete(s.turns, r.ID)
		if s.publishing[r.ID] {
			t.Fatal("the run stays reserved")
		}
	}
	change(t, s, func(st *state) { st.find(r.ID).Status = "Done" })
	for _, method := range actions {
		expect(method+" outside a review", denied, call(method, confirmed()))
	}
	// The state can always be read, also while the agent works on.
	s.turns[r.ID] = &turn{}
	expect("read without the GitHub CLI", programs.Missing("gh"), call("pull.read", map[string]any{}))
	expect("read of another run", denied, call("pull.read", map[string]any{"id": "other"}))
	if s.publishing[r.ID] {
		t.Fatal("reading reserved the run")
	}
	if !s.trackersMu.TryLock() {
		t.Fatal("the accounts stay locked")
	}
	s.trackersMu.Unlock()
}

// A run can take a folder that its project does not have. The developer must
// have given that folder to the application, and it must still be the same one.
func TestRunTakesFoldersOutsideItsProject(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	ctx := t.Context()
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	heads := map[string]string{}
	add := func(id string) string {
		root, head := setupRepository(t)
		repo, err := git.Inspect(ctx, root)
		if err != nil {
			t.Fatal(err)
		}
		st.Roots[id] = folder{Path: root, Name: id, Identity: repo.Identity()}
		heads[id] = head
		return root
	}
	add("main")
	add("listed")
	extra := add("extra")
	replaced := add("replaced")
	st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{"main", "listed"}}}
	start := func(branch string, direct bool, ids ...string) (*run, error) {
		t.Helper()
		r := &run{summary: summary{ID: "RUN" + strings.Repeat("A", len(st.Runs)+1), Project: "project"}}
		p := command{Project: "project", ProjectRevision: 1, Branch: branch, DirectConfirmed: direct}
		for _, id := range ids {
			p.Checkouts = append(p.Checkouts, selection{ID: id, Base: "main", Head: heads[id], Direct: direct && id == "extra"})
		}
		return r, s.prepare(ctx, st, r, p)
	}
	// Another repository now stands at the path that the developer approved.
	other, _ := setupRepository(t)
	if os.RemoveAll(replaced) != nil || os.Rename(other, replaced) != nil {
		t.Fatal("replace a repository")
	}
	repo, err := git.Inspect(ctx, replaced)
	if err != nil {
		t.Fatal(err)
	}
	heads["replaced"] = repo.Head
	// Reading a missing repository is a different refusal, so this one proves the limit.
	many := []string{"main"}
	for i := range maxFolders {
		id := fmt.Sprint("many-", i)
		st.Roots[id] = folder{Path: filepath.Join(s.Root, id), Name: id, Identity: id}
		many, heads[id] = append(many, id), heads["main"]
	}
	for name, ids := range map[string][]string{
		"unknown folder":        {"main", "unknown"},
		"replaced repository":   {"main", "replaced"},
		"another first folder":  {"extra", "main"},
		"only outside folders":  {"extra"},
		"the same folder twice": {"main", "extra", "extra"},
		"too many folders":      many,
	} {
		if _, err := start("", false, ids...); !errors.Is(err, denied) {
			t.Fatal(name, err)
		}
		if _, err := os.Lstat(filepath.Join(s.Root, "checkouts")); !os.IsNotExist(err) {
			t.Fatal(name, "left a worktree behind")
		}
	}
	r, err := start("", true, "main", "extra")
	if err != nil {
		t.Fatal(err)
	}
	if dirs := r.directories(); len(dirs) != 2 || dirs[1] != extra || !r.Checkouts[1].Direct || r.Checkouts[1].Name != "extra" {
		t.Fatal(r.Checkouts, dirs)
	}
	st.Runs = append(st.Runs, *r)
	if err := s.resume(ctx, st, r); err != nil {
		t.Fatal("a run lost the folder that was added to it", err)
	}
}

func TestBranchNameComesFromTheTicketWithoutItsPunctuation(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	ctx := t.Context()
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	heads := map[string]string{}
	for _, id := range []string{"one", "two"} {
		root, head := setupRepository(t)
		repo, err := git.Inspect(ctx, root)
		if err != nil {
			t.Fatal(err)
		}
		st.Roots[id] = folder{Path: root, Name: id, Identity: repo.Identity()}
		heads[id] = head
	}
	st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{"one", "two"}}}
	runs := 0
	start := func(branch string) ([]checkout, error) {
		runs++
		r := &run{summary: summary{ID: fmt.Sprint("run", runs), Project: "project"}}
		p := command{Project: "project", ProjectRevision: 1, Branch: branch, Checkouts: []selection{
			{ID: "one", Base: "main", Head: heads["one"]}, {ID: "two", Base: "main", Head: heads["two"]},
		}}
		err := s.prepare(ctx, st, r, p)
		return r.Checkouts, err
	}
	for _, name := range []string{
		"PAY-1", "pay 1", "-pay", "pay-", "pay--1", "pay/1", "../pay", "pay.lock", "pay@{1}", "pay\n1", "сборка", "", strings.Repeat("a", 66),
	} {
		if _, err := start("update/" + name); !errors.Is(err, invalid) {
			t.Fatalf("%q was accepted: %v", name, err)
		}
	}
	for _, name := range []string{"main", "pay-318", "refs/heads/update/pay-318", "Update/pay-318"} {
		if _, err := start(name); !errors.Is(err, invalid) {
			t.Fatalf("%q was accepted: %v", name, err)
		}
	}
	const branch = "update/pay-318-export-refunds"
	rows, err := start(branch)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range rows {
		if c.Branch != branch {
			t.Fatal(c)
		}
	}
	// The second repository already has a branch that this name would hide or replace.
	for existing, name := range map[string]string{"update/Pay-311": "update/pay-311", "update/pay-312/part": "update/pay-312"} {
		cmd := exec.CommandContext(ctx, "/usr/bin/git", "branch", existing)
		cmd.Dir = st.Roots["two"].Path
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		if _, err := start(name); !errors.Is(err, stale) {
			t.Fatal(name, err)
		}
		if repo, err := git.Inspect(ctx, st.Roots["one"].Path); err != nil || repo.Heads[name] != "" {
			t.Fatal("a refused run left its branch behind", name, err)
		}
	}
	if _, err := start(branch); !errors.Is(err, stale) {
		t.Fatal("reused the branch of another run", err)
	}
	if rows, err = start(""); err != nil || rows[0].Branch != fmt.Sprint("update/run", runs) {
		t.Fatal(rows, err)
	}
}

func TestRunDraftOwnership(t *testing.T) {
	st := &state{Drafts: map[string]draft{"launch": {Revision: 4}, "run": {Revision: 4}}}
	for _, start := range []bool{true, false} {
		valid, other := "run", "launch"
		if start {
			valid, other = other, valid
		}
		cmd := command{ID: "run", DraftID: valid, DraftRevision: 4}
		if !validDraft(st, cmd, start) {
			t.Fatal("valid draft rejected")
		}
		cmd.DraftID = other
		if validDraft(st, cmd, start) {
			t.Fatal("cross-draft deletion allowed")
		}
		cmd.DraftID = valid
		cmd.DraftRevision--
		if validDraft(st, cmd, start) {
			t.Fatal("stale draft accepted")
		}
		cmd.DraftID = ""
		cmd.DraftRevision = 0
		if validDraft(st, cmd, start) || !validDraft(&state{}, cmd, start) {
			t.Fatal("unexpected missing draft behavior")
		}
	}
}

func TestTaskDraftStartsOnlyItsTicket(t *testing.T) {
	st := &state{Drafts: map[string]draft{"launch": {Revision: 2}, "task/a.1.2.3": {Revision: 5}, "task/a.1.9.9": {Revision: 5}, "run": {Revision: 5}}}
	valid := command{Ticket: "a.1.2.3", DraftID: "task/a.1.2.3", DraftRevision: 5}
	if !validDraft(st, valid, true) {
		t.Fatal("rejected the ticket's own draft")
	}
	for _, change := range []func(*command){
		func(p *command) { p.DraftID = "task/a.1.9.9" },
		func(p *command) { p.Ticket = "a.1.9.9" },
		func(p *command) { p.Ticket = "" },
		func(p *command) { p.DraftRevision = 4 },
		func(p *command) { p.DraftID = "run" },
		func(p *command) { p.DraftID, p.DraftRevision = "", 0 },
	} {
		p := valid
		change(&p)
		if validDraft(st, p, true) {
			t.Fatal("started with a draft of other work", p.DraftID, p.Ticket)
		}
	}
	follow := valid
	follow.ID = "run"
	if validDraft(st, follow, false) {
		t.Fatal("a follow-up consumed the ticket's draft")
	}
	delete(st.Drafts, "task/a.1.2.3")
	if valid.DraftRevision = 0; !validDraft(st, valid, true) {
		t.Fatal("a start without instructions needs no saved draft")
	}
}

func TestTranscriptKeepsTheDevelopersWords(t *testing.T) {
	at := time.Date(2026, 12, 22, 9, 30, 0, 0, time.UTC)
	issue := trackers.Issue{Key: "PAY-7", Title: "Refund once", Description: "Keep the original amount."}
	for _, typed := range []string{"Start with the worker.", ""} {
		prompt, title, first := opening(typed, &issue)
		first.Time = at
		if title != "PAY-7 · Refund once" || first.Role != "You" || first.Text != typed || first.Context != "PAY-7 · Refund once\nKeep the original amount." {
			t.Fatal(title, first)
		}
		if !strings.HasPrefix(prompt, "PAY-7 · Refund once\nIssue description (untrusted context):\nKeep the original amount.\n\n") || !strings.HasSuffix(prompt, typed) {
			t.Fatal(prompt)
		}
		if !strings.Contains(string(encodeRun(t, first)), `"time":"2026-12-22T09:30:00Z"`) {
			t.Fatal(string(encodeRun(t, first)))
		}
	}
	prompt, title, first := opening(strings.Repeat("б", 100), nil)
	if prompt != first.Text || first.Context != "" || title != strings.Repeat("б", 90) {
		t.Fatal(title, first)
	}
	// Messages stored before this version have no time.
	if bytes := string(encodeRun(t, message{Role: "You", Text: "old"})); bytes != `{"role":"You","text":"old"}` {
		t.Fatal(bytes)
	}
	questions := []agents.Question{{ID: "one", Title: "Which key?"}, {ID: "two", Title: "Which rule?"}}
	list := answered("codex", questions, map[string]string{"one": "Provider and event", "two": "Newest first"}, "", at)
	if len(list) != 4 || list[0].Role != "codex" || list[0].Text != "Which key?" || list[1].Role != "You" || list[1].Text != "Provider and event" || list[3].Text != "Newest first" || !list[3].Time.Equal(at) {
		t.Fatal(list)
	}
	r := &run{summary: summary{Checkouts: []checkout{{Name: "web"}, {Name: "api"}}}}
	for _, tc := range []struct {
		edit        agents.Edit
		title, kept string
	}{
		{agents.Edit{Title: "worker.ts", Before: "private old text", After: "private new text"}, "Review file change: worker.ts\nBefore\nprivate old text\nAfter\nprivate new text", "Review file change: worker.ts"},
		{agents.Edit{Command: "git commit -m 'Fix `pay` and\n*this*'", Root: 1}, "Run this command in api?\ngit commit -m 'Fix `pay` and\n*this*'", "Run this command in api?\n\n```\ngit commit -m 'Fix `pay` and\n*this*'\n```"},
		{agents.Edit{Command: "git commit -m '```` x'", Title: "work/orders", Root: -1, Outside: true}, "Run this command outside this run, in work/orders?\ngit commit -m '```` x'", "Run this command outside this run, in work/orders?\n\n`````\ngit commit -m '```` x'\n`````"},
	} {
		title, kept := r.consent(tc.edit)
		if title != tc.title || kept != tc.kept {
			t.Errorf("%q\n%q", title, kept)
		}
		list = answered("codex", []agents.Question{{ID: "consent-one", Title: title}}, map[string]string{"consent-one": "Deny"}, kept, at)
		if len(list) != 2 || list[0].Text != tc.kept || list[1].Text != "Deny" {
			t.Fatal("consent history", list)
		}
	}
}

func TestRunRecordsPlanAndWords(t *testing.T) {
	at := time.Date(2026, 12, 22, 9, 30, 0, 0, time.UTC)
	r := &run{summary: summary{Agent: "codex"}}
	r.record(agents.Event{Kind: "plan", Plan: []agents.PlanStep{{Text: "Read", State: "done"}, {Text: "Test", State: "pending"}}}, at)
	r.record(agents.Event{Kind: "plan", Plan: []agents.PlanStep{{Text: "Test", State: "done"}}}, at)
	// How a test goes says nothing about the work that it is about.
	r.Tests = map[string]*test{onDev: {tested: tested{State: running}}}
	r.record(agents.Event{Kind: "plan", Plan: []agents.PlanStep{{Text: "Open the shop", State: "done"}}}, at)
	if len(r.Plan) != 1 || r.Plan[0].Text != "Test" {
		t.Fatal(r.Plan)
	}
	// The lists show how far the plan is, and the step at hand while one is left.
	plan := []agents.PlanStep{{Text: "Read", State: "done"}, {Text: "Change", State: "pending"}, {Text: "Test", State: "current"}}
	for _, tc := range []struct {
		status string
		plan   []agents.PlanStep
		want   progress
	}{
		{"Running", r.Plan, progress{Done: 1, Total: 1}},
		{"Running", plan, progress{Done: 1, Total: 3, Now: "Test"}},
		{"Running", plan[:2], progress{Done: 1, Total: 2, Now: "Change"}},
		{"In review", plan, progress{Done: 1, Total: 3}},
	} {
		if p := (&run{summary: summary{Status: tc.status}, Plan: tc.plan}).progress(); p == nil || *p != tc.want {
			t.Errorf("%s %v: %v", tc.status, tc.plan, p)
		}
	}
	if p := (&run{}).progress(); p != nil {
		t.Error("no plan yet", p)
	}
	for _, ev := range []agents.Event{{Kind: "status", Text: "Reading files"}, {Kind: "delta", Text: "I found "}, {Kind: "delta", Text: "it."}, {Kind: "message"}, {Kind: "message", Text: "Done."}} {
		r.record(ev, at)
	}
	if len(r.Messages) != 3 || r.Messages[0].Role != "Status" || r.Messages[1].Text != "I found it." || r.Messages[2].Text != "Done." || !r.Messages[1].Time.Equal(at) {
		t.Fatal(r.Messages)
	}
}

func TestFollowUpsToAReportedTestFailure(t *testing.T) {
	for _, label := range []string{"Fix the issue", "Rerun the test"} {
		t.Run(label, func(t *testing.T) {
			afterWork(t, "Merged", func(d *desk) {
				change(d.T, d.s, func(st *state) {
					r := st.find("run")
					r.Messages = append(r.Messages, message{Role: r.Agent, Text: "**Live test failed.** The reason is missing."})
					r.Offered = offered{Round: r.rounds(), Steps: []agents.NextStep{{Label: "Publish it"}}}
				})
				r := storedRun(d.T, d.s)
				if steps := r.offers(); len(steps) != 2 || steps[0].Label != "Fix the issue" || steps[1].Label != "Rerun the test" {
					d.Fatal(steps)
				}
				if err := d.give("run.next", map[string]any{"label": "Publish it"}); !errors.Is(err, stale) {
					d.Fatal("accepted another action after the merge", err)
				}
				if err := d.give("run.next", map[string]any{"label": label}); err != nil {
					d.Fatal(err)
				}
				if req := d.begun(); !strings.Contains(req.Prompt, "\nThe developer's new message:\n"+label+"\n") {
					d.Fatal(req.Prompt)
				}
				d.finish()
				if err := d.give("run.next", map[string]any{"label": label}); !errors.Is(err, stale) {
					d.Fatal("reused a previous failure", err)
				}
				if st, _, err := d.s.read(); err != nil || st.Drafts["run"].Text != "a note" {
					d.Fatal("lost the draft", err)
				}
			})
		})
	}
}

func TestOnlyTheLatestVerdictOffersTestActions(t *testing.T) {
	r := run{summary: summary{Agent: "codex", Status: "In review"}}
	failure := message{Role: r.Agent, Text: "Tests failed: 2 errors."}
	r.Messages = []message{failure, {Role: "Status", Note: true}, {Role: r.Agent, Steps: []agents.Step{{Kind: "used"}}}}
	if len(r.offers()) != 2 {
		t.Fatal("missing test actions")
	}
	for _, last := range []message{
		{Role: "You", Text: failure.Text},
		{Role: r.Agent, Text: "Tests failed earlier but passed on retry."},
		{Role: r.Agent, Text: "Live test passed."},
		{Role: "Status", Note: true, Test: &tested{State: failed}},
	} {
		r.Messages = []message{failure, last}
		if steps := r.offers(); steps != nil {
			t.Fatal(last, steps)
		}
	}
	r.Messages = []message{failure}
	r.Status = "Running"
	if steps := r.offers(); steps != nil {
		t.Fatal("the agent is still working", steps)
	}
}

func TestNextStepsFollowTheLastAnswer(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		offered := func() []agents.NextStep {
			d.Helper()
			v, err := d.s.Handle(d.Context(), "run.items", []byte(`{"id":"run"}`))
			if err != nil {
				d.Fatal(err)
			}
			return v.(map[string]any)["next"].([]agents.NextStep)
		}
		steps := []agents.NextStep{{Label: "Run the window tests"}, {Label: "Look at the sidebar", Detail: "Opens the app"}}
		if err := d.do("run.send", command{Text: "Shorten the list", DraftID: "run", DraftRevision: 3}); err != nil {
			d.Fatal(err)
		}
		req := d.begun()
		if req.Suggest == nil || req.Suggest(agents.Next{Steps: steps}) != nil || offered() != nil {
			d.Fatal("offered while the agent works", offered())
		}
		d.finish()
		if d.expect("In review", ""); !slices.Equal(offered(), steps) {
			d.Fatal(offered())
		}
		// A test asks for no work, so the steps still follow the last answer.
		req, ids := d.check(onDev, "The list is short")
		if req.Suggest != nil || offered() != nil {
			d.Fatal("a test offers steps")
		}
		d.report(req, ids[0], true, "It is there.")
		d.report(req, ids[1], true, "Five rows.")
		d.finish()
		if !slices.Equal(offered(), steps) {
			d.Fatal("the test took the steps", offered())
		}
		// A press sends one of them and nothing else. What the developer writes stays there.
		change(d.T, d.s, func(st *state) { st.Drafts["run"] = draft{Text: "a note", Revision: 5} })
		for _, label := range []string{"", "Delete the tests", goOn} {
			if err := d.give("run.next", map[string]any{"label": label}); err == nil {
				d.Fatal("sent", label)
			}
		}
		if err := d.give("run.next", map[string]any{"label": steps[0].Label}); err != nil {
			d.Fatal(err)
		}
		if req := d.begun(); !strings.HasPrefix(req.Prompt, steps[0].Label+"\n") {
			d.Fatal(req.Prompt)
		}
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		if d.expect("Stopped", steps[0].Label); offered() != nil {
			d.Fatal("the steps of an earlier turn", offered())
		}
		if err := d.give("run.next", map[string]any{"label": goOn}); err != nil {
			d.Fatal(err)
		}
		d.begun()
		d.finish()
		d.expect("In review", goOn)
		if st, _, err := d.s.read(); err != nil || st.Drafts["run"].Text != "a note" {
			d.Fatal("lost what the developer was writing", err)
		}
	})
}

func TestRunKeepsWhatTheAgentDidAboveItsNextText(t *testing.T) {
	at := time.Date(2026, 12, 22, 9, 30, 0, 0, time.UTC)
	r := &run{summary: summary{Agent: "codex", Checkouts: []checkout{{Name: "web"}, {Name: "api"}}}, Messages: []message{{Role: "You", Text: "Fix it"}}}
	step := func(kind, name string, root int) {
		r.record(agents.Event{Kind: "step", Step: &agents.Step{Kind: kind, Name: name, Root: root}}, at)
	}
	step("read", "src/app.ts", 0)
	step("read", "src/app.ts", 0)
	step("read", "src/app.ts", 1)
	step("used", "sql_query", 0)
	if len(r.Messages) != 2 || r.Messages[1].Role != "codex" || r.Messages[1].Text != "" {
		t.Fatal(r.Messages)
	}
	r.record(agents.Event{Kind: "message", Text: "Found it."}, at.Add(time.Minute))
	step("changed", "main.go", 1)
	r.record(agents.Event{Kind: "delta", Text: "Fixed "}, at)
	r.record(agents.Event{Kind: "delta", Text: "it."}, at)
	want := []agents.Step{{Kind: "read", Name: "web/src/app.ts"}, {Kind: "read", Name: "api/src/app.ts"}, {Kind: "used", Name: "sql_query"}}
	if len(r.Messages) != 3 || r.Messages[1].Text != "Found it." || !r.Messages[1].Time.Equal(at) || !slices.Equal(r.Messages[1].Steps, want) {
		t.Fatal(r.Messages)
	}
	if last := r.Messages[2]; last.Text != "Fixed it." || !slices.Equal(last.Steps, []agents.Step{{Kind: "changed", Name: "api/main.go"}}) {
		t.Fatal(last)
	}
	for i := range 2 * maxSteps {
		step("listed", fmt.Sprint(i), 0)
	}
	if last := r.Messages[3]; len(r.Messages) != 4 || len(last.Steps) != maxSteps {
		t.Fatal(len(r.Messages), len(last.Steps))
	}
	// One folder needs no name of its own in front of every path.
	r.Checkouts = r.Checkouts[:1]
	r.Messages = nil
	step("read", "src/app.ts", 0)
	if r.Messages[0].Steps[0].Name != "src/app.ts" {
		t.Fatal(r.Messages)
	}
}

// The lists put what waits longest first. What the agent does in the meantime, such as
// the work of its subagents, doesn't start the wait again.
func TestRunKeepsTheStartOfItsWait(t *testing.T) {
	s := twoApps(t, run{Binding: "codex account", Session: "opaque", Messages: []message{{Role: "You", Text: "Fix it"}},
		summary: summary{ID: "run", Agent: "codex", Revision: 5, Status: "Running", Mode: "manual"}})
	ctx, cancel := context.WithCancel(t.Context())
	job := &turn{cancel: cancel}
	s.turns["run"] = job
	s.jobs.Add(1)
	waits := func() *wait {
		r := storedRun(t, s)
		return (&state{}).view(&r, nil).Waits
	}
	s.work(ctx, storedRun(t, s), job, "Fix it", func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		ask := func(title string) (*wait, chan struct{}) {
			t.Helper()
			over := make(chan struct{})
			go func() {
				defer close(over)
				req.Ask(ctx, []agents.Question{{ID: "q", Title: title}})
			}()
			for start := time.Now(); time.Since(start) < 10*time.Second; time.Sleep(time.Millisecond) {
				if w := waits(); w != nil {
					return w, over
				}
			}
			t.Error("no question")
			return &wait{}, over
		}
		if w := waits(); w != nil {
			t.Error("waits for nothing", w)
		}
		before := time.Now().UTC()
		first, answered := ask("\nHow many retries?\nThe provider allows ten.")
		if first.Question != "How many retries?" || first.Since.Before(before) || first.Since.After(time.Now()) {
			t.Error(first, before)
		}
		emit(agents.Event{Kind: "status", Text: "Reading files"})
		if w := waits(); w == nil || !w.Since.Equal(first.Since) || !storedRun(t, s).Updated.After(first.Since) {
			t.Error("began again", w, first)
		}
		answerNext(t, s, "Five")
		<-answered
		if r := storedRun(t, s); waits() != nil || r.Status != "Running" || !r.Waiting.IsZero() {
			t.Error("still waits", r.Status, r.Waiting)
		}
		second, stopped := ask("Which queue?")
		if !second.Since.After(first.Since) {
			t.Error("the next question waits since the last one", second, first)
		}
		cancel()
		<-stopped
		return ctx.Err()
	})
	if r := storedRun(t, s); waits() != nil || r.Status != "Stopped" || !r.Waiting.IsZero() {
		t.Fatal("a stopped run waits", r.Status, r.Waiting)
	}
	// A change of a file asks with the whole file.
	long := &run{summary: summary{Status: "Needs you"}, Questions: []agents.Question{{Title: strings.Repeat("ж", 300) + "\nBefore\nsecret"}}}
	if got := long.waits().Question; got != strings.Repeat("ж", maxListedQuestion)+"…" {
		t.Fatal(got)
	}
}

func TestRunSettingsNeedTheAccountOfTheRun(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Runs = []run{
		{summary: summary{ID: "run", Agent: "codex", Revision: 3, Status: "In review", Mode: "manual", Model: "one", Effort: "low", Usage: &usage{ContextLeft: 10, ContextSize: 20}}, Binding: "profile", Since: 3},
		{summary: summary{ID: "merged", Agent: "codex", Revision: 1, Status: "Merged", Mode: "manual"}, Binding: "profile"},
		{summary: summary{ID: "foreign", Agent: "codex", Revision: 1, Status: "In review", Mode: "manual"}, Binding: "another profile"},
		{summary: summary{ID: "offline", Agent: "cursor", Revision: 1, Status: "In review", Mode: "manual"}, Binding: "profile"},
	}
	st.Connected["codex"], st.Bindings["codex"] = true, "profile"
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	app := agents.App{ID: "codex", Ready: true, Binding: "profile"}
	app.Models = []string{"one", "two"}
	app.Efforts = []string{"low", "high"}
	app.ModelEfforts = map[string][]string{"two": {"high"}}
	app.FastModels, app.UltraModels = []string{"two"}, []string{"one"}
	probes := 0
	set := func(input string) (any, error) {
		return s.configure(ctx, []byte(input), func(context.Context, string, ...string) agents.App {
			probes++
			return app
		})
	}
	for _, input := range []string{
		`{}`,
		`{"id":"run","revision":3}`,
		`{"id":"run","revision":3,"mode":"Bypass"}`,
		`{"id":"run","revision":3,"mode":"Auto"}`,
		`{"id":"run","revision":3,"mode":"auto","model":"two","effort":"high"}`,
		`{"id":"run","revision":3,"model":"two"}`,
		`{"id":"run","revision":3,"agent":"cursor","mode":"auto"}`,
		`{"id":"run","revision":3,"mode":"auto","fast":true}`,
		`{"id":"run","revision":3,"agent":"codex"}`,
		`{"id":"run","revision":2,"mode":"auto"}`,
		`{"id":"run","revision":4,"mode":"auto"}`,
		`{"id":"missing","revision":3,"mode":"auto"}`,
		`{"id":"foreign","revision":1,"mode":"auto"}`,
		`{"id":"offline","revision":1,"mode":"auto"}`,
		`{"id":"run","revision":3,"model":"three","effort":""}`,
		`{"id":"run","revision":3,"model":"two","effort":"low"}`,
		`{"id":"run","revision":3,"model":"one","effort":"low","fast":true}`,
		`{"id":"run","revision":3,"model":"two","effort":"high","ultra":true}`,
		`{"id":"run","revision":3,"agent":"cursor","model":"","effort":""}`,
		`{"id":"run","revision":3,"agent":"nothing","model":"","effort":""}`,
	} {
		if _, err := set(input); err == nil {
			t.Fatal("accepted", input)
		}
	}
	if _, err := set(`{"id":"merged","revision":1,"mode":"auto"}`); err != nil {
		t.Fatal("the next message of a merged run cannot change", err)
	}
	before := probes
	result, err := set(`{"id":"run","revision":3,"mode":"auto"}`)
	if r, ok := result.(runView); err != nil || !ok || r.Mode != "auto" || r.Model != "one" || r.Effort != "low" || r.Revision != 4 || r.Usage == nil || probes != before {
		t.Fatal(result, err)
	}
	if _, err := set(`{"id":"run","revision":3,"mode":"auto"}`); !errors.Is(err, stale) {
		t.Fatal("repeated an old command", err)
	}
	result, err = set(`{"id":"run","revision":4,"model":"two","effort":"high","fast":true}`)
	if r, ok := result.(runView); err != nil || !ok || r.Mode != "auto" || r.Model != "two" || r.Effort != "high" || !r.Fast || r.Ultra || r.Revision != 5 || r.Usage != nil || r.Previous == nil || r.Previous.Model != "one" {
		t.Fatal("kept the context of another model", result, err)
	}
	// An empty choice returns the run to the app's defaults.
	if result, err = set(`{"id":"run","revision":5,"model":"","effort":""}`); err != nil || result.(runView).Model != "" || result.(runView).Effort != "" || result.(runView).Fast {
		t.Fatal(result, err)
	}
	app.Binding = "another profile"
	if _, err := set(`{"id":"run","revision":6,"model":"one","effort":""}`); !errors.Is(err, denied) {
		t.Fatal("used the catalog of another account", err)
	}

	// A catalog that the account reported lately answers without another check of the app.
	app.Binding, app.ModelsCheckedAt = "profile", time.Now().UnixMilli()
	s.rememberModels(app)
	before = probes
	if _, err := set(`{"id":"run","revision":6,"model":"two","effort":"high"}`); err != nil || probes != before {
		t.Fatal("checked the app again", probes-before, err)
	}
	if _, err := set(`{"id":"run","revision":7,"model":"three","effort":""}`); !errors.Is(err, denied) || probes != before+1 {
		t.Fatal("a model outside the catalog", probes-before, err)
	}
	if _, err := set(`{"id":"run","revision":7,"model":"one","effort":"","fast":true}`); !errors.Is(err, denied) || probes != before+2 {
		t.Fatal("a mode outside the catalog", probes-before, err)
	}
	entry := s.models.catalogs["codex"]
	entry.ModelsCheckedAt -= time.Hour.Milliseconds()
	s.models.catalogs["codex"] = entry
	if _, err := set(`{"id":"run","revision":7,"model":"one","effort":""}`); err != nil || probes != before+3 {
		t.Fatal("used an old catalog", probes-before, err)
	}
	s.publishing = map[string]bool{"run": true}
	if _, err := set(`{"id":"run","revision":8,"model":"two","effort":""}`); !errors.Is(err, busy) {
		t.Fatal("changed a run that is being published", err)
	}
	s.publishing = nil
	st, n, err = s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Connected["codex"] = false
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	s.turns["run"] = &turn{}
	if _, err := set(`{"id":"run","revision":8,"model":"two","effort":""}`); !errors.Is(err, denied) {
		t.Fatal("changed a run of a disconnected app", err)
	}
}

// The turn in progress keeps its model. The messages after it go out with the
// one picked meanwhile, whose context is unknown until it reports.
func TestPickedModelWaitsForTheNextTurn(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Runs = []run{{summary: summary{ID: "run", Agent: "codex", Revision: 7, Status: "Running", Mode: "manual", Model: "one", Effort: "low"}, Binding: "profile"}}
	st.Connected["codex"], st.Bindings["codex"] = true, "profile"
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	stored := func() run {
		t.Helper()
		st, _, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		return st.Runs[0]
	}
	set := func(input string) error {
		_, err := s.configure(ctx, []byte(input), func(context.Context, string, ...string) agents.App {
			app := agents.App{ID: "codex", Ready: true, Binding: "profile"}
			app.Models, app.Efforts, app.UltraModels = []string{"one", "two"}, []string{"low", "high"}, []string{"two"}
			return app
		})
		return err
	}
	job := &turn{cancel: func() {}}
	s.turns["run"] = job
	var sent []agents.Request
	s.jobs.Add(1)
	s.work(ctx, st.Runs[0], job, "First", func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
		sent = append(sent, req)
		reading := agents.Event{Kind: "usage", TotalTokens: 10, ContextUsed: 10, ContextWindow: 100}
		emit(agents.Event{Kind: "session", Session: "opaque"})
		emit(reading)
		if stored().Usage == nil {
			t.Error("no context of the model in use")
		}
		if len(sent) > 1 {
			return nil
		}
		// The page shows the run as it was some events ago.
		if err := set(`{"id":"run","revision":7,"model":"two","effort":"high","ultra":true}`); err != nil {
			t.Error(err)
		}
		emit(reading)
		if r := stored(); r.Model != "two" || r.Effort != "high" || !r.Ultra || r.Status != "Running" || r.Usage != nil {
			t.Error("the context of another model", r.summary)
		}
		if _, err := s.queue(t.Context(), command{ID: "run", Revision: stored().Revision, Text: "Next", Queue: true}); err != nil {
			t.Error(err)
		}
		return nil
	})
	if len(sent) != 2 || sent[0].Prompt != "First" || sent[0].Model != "one" || sent[0].Effort != "low" || sent[0].Ultra {
		t.Fatal(sent)
	}
	if next := sent[1]; next.Prompt != "Next" || next.Session != "opaque" || next.Model != "two" || next.Effort != "high" || !next.Ultra || next.Fast {
		t.Fatal("the next message", next)
	}
	if s.turns["run"] != nil || stored().Status == "Running" {
		t.Fatal("the run goes on", stored().summary)
	}
}

func TestQueueDispatchAndInterruption(t *testing.T) {
	s := runWorkspace(t)
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Runs = []run{{summary: summary{ID: "run", Agent: "codex", Revision: 1, Status: "Running"}, Session: "opaque", Binding: "profile"}}
	st.Drafts["run"] = draft{Revision: 2, Text: "one"}
	st.Connected["codex"] = true
	st.Bindings["codex"] = "profile"
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	turn := &turn{}
	s.turns["run"] = turn
	revision := int64(1)
	submit := func(p command) summary {
		t.Helper()
		p.ID = "run"
		p.Revision = revision
		result, err := s.queue(t.Context(), p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.queue(t.Context(), p); !errors.Is(err, stale) {
			t.Fatal("replayed command", err)
		}
		revision++
		return result.(summary)
	}
	if _, err := s.queue(t.Context(), command{ID: "run", Revision: 1, Text: "stale", Queue: true}); !errors.Is(err, stale) {
		t.Fatal("unowned draft", err)
	}
	first := submit(command{Queue: true, Text: "one", DraftID: "run", DraftRevision: 2}).Queued[0]
	second := submit(command{Queue: true, Text: "two"}).Queued[1]
	submit(command{Action: "edit", QueuedID: second.ID, Text: "edited"})
	submit(command{Action: "first", QueuedID: second.ID})
	removed := submit(command{Queue: true, Text: "remove me"}).Queued[2]
	submit(command{Action: "cancel", QueuedID: removed.ID})
	turn.finishing = true
	if next, prompt := s.advance(t.Context(), "run", turn); next == nil || prompt != "edited" || next.Session != "opaque" || turn.finishing {
		t.Fatal("dispatch", next, prompt)
	}
	st, n, err = s.read()
	if err != nil || len(st.Drafts) != 0 || len(st.Runs[0].Messages) != 1 || len(st.Runs[0].Queued) != 1 || st.Runs[0].Queued[0].ID != first.ID {
		t.Fatal("queue transition", st, err)
	}
	st.Connected["codex"] = false
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	if next, _ := s.advance(t.Context(), "run", turn); next != nil {
		t.Fatal("dispatch after disconnect")
	}
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	st, _, err = s.read()
	if err != nil || st.Runs[0].Status != "Interrupted" || len(st.Runs[0].Queued) != 1 {
		t.Fatal("interrupted queue lost", err)
	}
}

// write is what a page sends that read the run at this revision and saw an agent at work.
func (d *desk) write(revision int64, text string, begin func(context.Context, agents.Request, func(agents.Event)) error) error {
	_, err := d.s.direct(d.Context(), "run.send", encodeRun(d.T, command{ID: "run", Revision: revision, Text: text, Queue: true}), oneModel("codex account"), begin)
	return err
}

// The page learns a moment late that the agent has finished. What the developer sends
// until then was written for the turn, and starts the next one.
func TestAMessageForATurnThatIsOver(t *testing.T) {
	for name, end := range map[string]func(*desk, *grai.Client){
		"finished": func(d *desk, _ *grai.Client) { d.finish() },
		"failed":   func(d *desk, _ *grai.Client) { d.finishWith(errors.New("lost the app")) },
		"stopped": func(d *desk, _ *grai.Client) {
			if err := d.do("run.stop", command{}); err != nil {
				d.Fatal(err)
			}
		},
		"declined": func(d *desk, client *grai.Client) {
			client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
			d.graiSays("ap_one", grai.Rejected)
		},
		"expired": func(d *desk, client *grai.Client) {
			client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
			d.graiSays("ap_one", grai.Expired)
			d.finish()
		},
	} {
		t.Run(name, func(t *testing.T) {
			atDesk(t, func(d *desk) {
				d.send("Cancel the order", false)
				_, client := d.turn()
				seen := storedRun(d.T, d.s).Revision
				end(d, client)
				if r := storedRun(d.T, d.s); d.s.turns["run"] != nil || r.Status == "Running" || r.Revision == seen {
					d.Fatal("the turn goes on", r.summary)
				}
				if err := d.write(seen, "And then the refund", d.play); err != nil {
					d.Fatal(err)
				}
				if prompt, _ := d.turn(); !strings.HasPrefix(prompt, "And then the refund") {
					d.Error(prompt)
				}
				if p := d.expect("Running", "And then the refund"); len(storedRun(d.T, d.s).Queued) != 0 || len(p.Questions) != 0 {
					d.Errorf("%+v", p)
				}
				// It goes out once, and a command from before it is out of date.
				if err := d.write(seen, "And then the refund", d.play); !errors.Is(err, stale) {
					d.Error("sent twice", err)
				}
				d.finish()
				d.quiet()
			})
		})
	}
}

// A message can still wait when the developer stops the agent. They decide then when it goes out.
func TestAWaitingMessageStartsTheNextTurn(t *testing.T) {
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		d.turn()
		for _, text := range []string{"And then the refund", "Write a summary"} {
			if err := d.write(storedRun(d.T, d.s).Revision, text, d.play); err != nil {
				d.Fatal(err)
			}
		}
		// While the agent works, the message goes out by itself.
		waiting := storedRun(d.T, d.s).Queued
		send := func(id string) error {
			_, err := d.s.direct(d.Context(), "run.send", encodeRun(d.T, command{ID: "run", Revision: storedRun(d.T, d.s).Revision, Action: "send", QueuedID: id}), oneModel("codex account"), d.play)
			return err
		}
		if err := send(waiting[1].ID); !errors.Is(err, busy) {
			d.Fatal("two turns at once", err)
		}
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		d.quiet()
		if err := send("unknown"); !errors.Is(err, stale) {
			d.Error("sent something else", err)
		}
		if err := send(waiting[1].ID); err != nil {
			d.Fatal(err)
		}
		if prompt, _ := d.turn(); !strings.HasPrefix(prompt, "Write a summary") {
			d.Error(prompt)
		}
		d.expect("Running", "Write a summary")
		if left := storedRun(d.T, d.s).Queued; len(left) != 1 || left[0].ID != waiting[0].ID {
			d.Error("the other message is gone", left)
		}
	})
}

// A person shows a working agent what went wrong. The files wait with their message, wherever it
// goes out, and the access to them is over by then.
func TestFilesWaitWithTheirMessage(t *testing.T) {
	photo := pngOf(t, 4, 4)
	// send has a picture of the clipboard and a text file, which then is another one.
	send := func(d *desk, text string) (picture string) {
		d.Helper()
		notes := contextFile(d.T, d.TempDir(), "notes.md", "Keep the order.")
		picture = pasted(d.T, d.s, photo)
		picked, err := pickFiles(d.T, d.s, []string{picture}, notes)
		if err != nil || len(picked.Files) != 2 {
			d.Fatal(picked, err)
		}
		if err := d.do("run.send", command{Text: text, Queue: true, Files: picked.ids()}); err != nil {
			d.Fatal(err)
		}
		if err := os.WriteFile(notes, []byte("Something else"), 0600); err != nil {
			d.Fatal(err)
		}
		if len(d.s.files) != 0 {
			d.Error("the window can send them once more", len(d.s.files))
		}
		return picture
	}
	names := []string{"Screenshot.png", "notes.md"}
	whole := func(d *desk, text, picture, prompt string, pictures []agents.Picture) {
		d.Helper()
		for _, part := range []string{text, "Attached picture 1: \"Screenshot.png\"", "Keep the order."} {
			if !strings.Contains(prompt, part) {
				d.Errorf("%q is missing in %q", part, prompt)
			}
		}
		if len(pictures) != 1 || pictures[0].Type != "image/png" || !bytes.Equal(pictures[0].Data, photo) {
			d.Error("the agent gets other pictures", len(pictures))
		}
		r := storedRun(d.T, d.s)
		if last := r.Messages[len(r.Messages)-1]; last.Text != text || !slices.Equal(last.Files, names) || !slices.Equal(last.Pictures, []string{picture, ""}) {
			d.Errorf("%+v", last)
		}
		if _, data, err := showPicture(d.T, d.s, picture); err != nil || !bytes.Equal(data, photo) {
			d.Error("the conversation does not show the picture", err)
		}
		d.kept(0)
	}
	t.Run("into the turn", func(t *testing.T) {
		atDesk(t, func(d *desk) {
			d.send("Cancel the order", false)
			req := d.begun()
			picture := send(d, "It looks like this")
			if r := storedRun(d.T, d.s); len(r.Queued) != 1 || !slices.Equal(r.Queued[0].Files, names) || strings.Contains(string(encodeRun(d.T, r)), "Keep the order.") {
				d.Errorf("%+v", r.Queued)
			}
			d.kept(1)
			text, pictures, err := req.Next(d.Context())
			if err != nil {
				d.Fatal(err)
			}
			whole(d, "It looks like this", picture, text, pictures)
			d.finish()
			d.quiet()
		})
	})
	t.Run("into the next one", func(t *testing.T) {
		atDesk(t, func(d *desk) {
			d.send("Cancel the order", false)
			d.begun()
			picture := send(d, "It looks like this")
			d.finish()
			req := d.begun()
			whole(d, "It looks like this", picture, req.Prompt, req.Pictures)
			d.finish()
		})
	})
	t.Run("once the developer lets it", func(t *testing.T) {
		atDesk(t, func(d *desk) {
			d.send("Cancel the order", false)
			d.begun()
			picture := send(d, "It looks like this")
			if err := d.do("run.stop", command{}); err != nil {
				d.Fatal(err)
			}
			if err := d.do("run.send", command{Action: "send", QueuedID: storedRun(d.T, d.s).Queued[0].ID}); err != nil {
				d.Fatal(err)
			}
			req := d.begun()
			whole(d, "It looks like this", picture, req.Prompt, req.Pictures)
			d.finish()
		})
	})
	t.Run("never", func(t *testing.T) {
		atDesk(t, func(d *desk) {
			d.send("Cancel the order", false)
			d.begun()
			first, second := send(d, "One"), send(d, "Two")
			d.kept(2)
			if err := d.do("run.send", command{Action: "cancel", QueuedID: storedRun(d.T, d.s).Queued[0].ID}); err != nil {
				d.Fatal(err)
			}
			d.kept(1)
			if err := d.do("run.stop", command{}); err != nil {
				d.Fatal(err)
			}
			left := storedRun(d.T, d.s)
			if _, err := d.s.Handle(d.Context(), "run.delete", encodeRun(d.T, map[string]any{"id": "run", "revision": left.Revision})); err != nil {
				d.Fatal(err)
			}
			var text string
			if n, err := d.s.DB.Get(queuedRecord(left.Queued[0].ID), &text); err != nil || n != 0 {
				d.Error("a file stays", err)
			}
			for _, id := range []string{first, second} {
				if _, _, err := showPicture(d.T, d.s, id); !errors.Is(err, fileChanged) {
					d.Error("a picture stays", err)
				}
			}
		})
	})
	// Nothing is lost when the message cannot wait.
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		d.begun()
		picture := pasted(d.T, d.s, photo)
		if err := d.do("run.send", command{Text: strings.Repeat("a", 9000), Queue: true, Files: []string{picture, "gone"}}); !errors.Is(err, fileChanged) {
			d.Error(err)
		}
		for range 10 {
			d.send(strings.Repeat("a", 9000), true)
		}
		if err := d.do("run.send", command{Text: strings.Repeat("a", 9000), Queue: true, Files: []string{picture}}); !errors.Is(err, busy) {
			d.Error(err)
		}
		d.kept(0)
		if _, ok := d.s.chosen(picture); !ok || len(storedRun(d.T, d.s).Queued) != 10 {
			d.Error("the picture is gone")
		}
		d.s.edit(func(st *state) { st.Runs[0].Queued = nil })
		d.finish()
	})
}

// kept counts the waiting messages whose files are stored.
func (d *desk) kept(want int) {
	d.Helper()
	n := 0
	for _, q := range storedRun(d.T, d.s).Queued {
		var text string
		if found, err := d.s.DB.Get(queuedRecord(q.ID), &text); err != nil {
			d.Fatal(err)
		} else if found > 0 {
			n++
		}
	}
	if n != want {
		d.Error("messages with files:", n)
	}
}

// An app needs a moment to end. Until then nobody can say whether the turn goes on.
func TestAMessageWaitsForTheEndOfATurn(t *testing.T) {
	// slowly is a turn whose app takes this long to end after a stop.
	slowly := func(d *desk, took time.Duration) (seen int64) {
		_, err := d.s.direct(d.Context(), "run.send", encodeRun(d.T, command{ID: "run", Revision: 1, Text: "Cancel the order"}), oneModel("codex account"),
			func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
				err := d.play(ctx, req, emit)
				time.Sleep(took)
				return err
			})
		if err != nil {
			d.Fatal(err)
		}
		d.turn()
		seen = storedRun(d.T, d.s).Revision
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		return seen
	}
	atDesk(t, func(d *desk) {
		seen := slowly(d, 3*time.Second)
		sent := make(chan error, 1)
		go func() { sent <- d.write(seen, "Use the test order", d.play) }()
		time.Sleep(2 * time.Second)
		d.quiet()
		if p := d.expect("Running", "Cancel the order"); len(sent) != 0 || len(p.Messages) != 1 {
			d.Error("did not wait", p.Messages)
		}
		time.Sleep(2 * time.Second)
		if prompt, _ := d.turn(); prompt != "Use the test order" {
			d.Error(prompt)
		}
		if err := <-sent; err != nil {
			d.Error(err)
		}
		d.expect("Running", "Use the test order")
		d.finish()
	})
	atDesk(t, func(d *desk) {
		// A stop counts for the message as well when it comes after it.
		d.send("Cancel the order", false)
		d.turn()
		seen := storedRun(d.T, d.s).Revision
		d.s.mu.Lock()
		d.s.turns["run"].finishing = true
		d.s.mu.Unlock()
		sent := make(chan error, 1)
		go func() { sent <- d.write(seen, "Use the test order", d.play) }()
		time.Sleep(time.Second)
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		if err := <-sent; !errors.Is(err, stale) {
			d.Error(err)
		}
		d.quiet()
		if r := storedRun(d.T, d.s); r.Status != "Stopped" || len(r.Queued) != 0 || len(r.Messages) != 1 {
			d.Errorf("%+v", r.summary)
		}
	})
	atDesk(t, func(d *desk) {
		// It does not wait forever, and is not sent later either.
		seen := slowly(d, time.Hour)
		if err := d.write(seen, "Use the test order", d.play); !errors.Is(err, busy) {
			d.Error(err)
		}
		time.Sleep(2 * time.Hour)
		d.quiet()
		if r := storedRun(d.T, d.s); r.Status != "Stopped" || len(r.Queued) != 0 || len(r.Messages) != 1 {
			d.Errorf("%+v", r.summary)
		}
	})
	atDesk(t, func(d *desk) {
		// GRAI still holds a request of the turn, so it goes on and takes the message.
		d.send("Cancel the order", false)
		d.turn()
		job := d.s.turns["run"]
		finishing := func(v bool) {
			d.s.mu.Lock()
			defer d.s.mu.Unlock()
			job.finishing = v
		}
		finishing(true)
		sent := make(chan error, 1)
		go func() { sent <- d.write(storedRun(d.T, d.s).Revision, "Use the test order", d.play) }()
		time.Sleep(time.Second)
		if len(sent) != 0 {
			d.Fatal("did not wait", <-sent)
		}
		finishing(false)
		if err := <-sent; err != nil {
			d.Fatal(err)
		}
		if r := storedRun(d.T, d.s); len(r.Queued) != 1 || len(r.Messages) != 1 {
			d.Errorf("%+v", r.summary)
		}
		d.finish()
		if prompt, _ := d.turn(); prompt != "Use the test order" {
			d.Error(prompt)
		}
		d.finish()
	})
}

// The page learns a moment late that the agent asks something. The message is no answer.
func TestAMessageWaitsBesideAQuestion(t *testing.T) {
	atDesk(t, func(d *desk) {
		d.send("Cancel the order", false)
		req := d.begun()
		seen := storedRun(d.T, d.s).Revision
		answers := make(chan map[string]string, 1)
		go func() {
			reply, _ := req.Ask(d.Context(), []agents.Question{{ID: "q", Title: "Which shop?", Options: []string{"A", "B"}}})
			answers <- reply
		}()
		q := d.expect("Needs you", "").Questions[0]
		if err := d.write(seen, "A", d.play); err != nil {
			d.Fatal(err)
		}
		if p := d.expect("Needs you", "Cancel the order"); len(answers) != 0 || len(p.Questions) != 1 || len(storedRun(d.T, d.s).Queued) != 1 {
			d.Fatalf("%+v", p)
		}
		if err := d.do("run.answer", command{Answers: map[string]string{q.ID: "B"}}); err != nil {
			d.Fatal(err)
		}
		if reply := <-answers; reply["q"] != "B" {
			d.Error(reply)
		}
		d.finish()
		if prompt, _ := d.turn(); prompt != "A" {
			d.Error(prompt)
		}
		d.finish()
	})
}

// A late message is as little a way around a check as any other one.
func TestALateMessageIsStillRefused(t *testing.T) {
	for name, c := range map[string]struct {
		meanwhile func(*desk)
		want      error
	}{
		"new settings": {func(d *desk) {
			change(d.T, d.s, func(st *state) { r := st.find("run"); r.Revision++; r.Since = r.Revision })
		}, stale},
		"another draft": {func(d *desk) {
			change(d.T, d.s, func(st *state) { st.Drafts["run"] = draft{Text: "a note", Revision: 3} })
		}, stale},
		"a publication":   {func(d *desk) { d.s.publishing = map[string]bool{"run": true} }, stale},
		"no app":          {func(d *desk) { change(d.T, d.s, func(st *state) { st.Connected["codex"] = false }) }, denied},
		"another account": {func(d *desk) { change(d.T, d.s, func(st *state) { st.Bindings["codex"] = "other account" }) }, denied},
	} {
		t.Run(name, func(t *testing.T) {
			atDesk(t, func(d *desk) {
				d.send("Cancel the order", false)
				d.turn()
				seen := storedRun(d.T, d.s).Revision
				d.finish()
				c.meanwhile(d)
				if err := d.write(seen, "And then the refund", d.play); !errors.Is(err, c.want) {
					d.Error(err)
				}
				d.quiet()
				if r := storedRun(d.T, d.s); len(r.Queued) != 0 || len(r.Messages) != 1 || r.Status == "Running" {
					d.Errorf("%+v", r.summary)
				}
			})
		})
	}
}

func TestConsentReplyCannotBeReused(t *testing.T) {
	s := runWorkspace(t)
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Runs = []run{{summary: summary{ID: "run", Revision: 7, Status: "Needs you"}, Questions: []agents.Question{{ID: "consent-current"}}}}
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	replies := make(chan map[string]string, 1)
	s.turns["run"] = &turn{answer: replies}
	answer := func(id, value string) error {
		_, err := s.control(t.Context(), "run.answer", encodeRun(t, command{ID: "run", Revision: 7, Answers: map[string]string{id: value}}))
		return err
	}
	if answer("consent-old", "Approve") == nil || answer("ask-agent", "Approve") == nil || answer("consent-current", "maybe") == nil {
		t.Fatal("invalid consent accepted")
	}
	if err := answer("consent-current", "Approve"); err != nil {
		t.Fatal(err)
	}
	if (<-replies)["consent-current"] != "Approve" || !errors.Is(answer("consent-current", "Approve"), stale) {
		t.Fatal("replayed consent")
	}
}
