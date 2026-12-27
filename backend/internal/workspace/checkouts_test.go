package workspace

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// sources is a workspace with one started run in the first two of its folders.
type sources struct {
	*testing.T
	s     *Service
	roots map[string]string
}

func startedRun(t *testing.T) *sources {
	t.Helper()
	gittest.Full(t)
	w := &sources{t, runWorkspace(t), map[string]string{}}
	t.Cleanup(w.s.Wait)
	change(t, w.s, func(st *state) {
		start := command{Project: "project", ProjectRevision: 1, Branch: "update/pay-318"}
		for _, id := range []string{"one", "two", "docs", "local"} {
			root, head := setupRepository(t)
			repo, err := git.Inspect(t.Context(), root)
			if err != nil {
				t.Fatal(err)
			}
			st.Roots[id], w.roots[id] = folder{Path: root, Name: id, Identity: repo.Identity()}, root
			if len(start.Checkouts) < 2 {
				start.Checkouts = append(start.Checkouts, selection{ID: id, Base: "main", Head: head})
			}
		}
		st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{"one", "two"}}}
		r := &run{summary: summary{ID: "RUN", Project: "project", Revision: 5, Status: "In review", Agent: "codex", Tokens: 700}, Session: "session", Binding: "account", Since: 3,
			Messages: []message{{Role: "You", Text: "Fix the export"}, {Role: "codex", Text: "Done"}}}
		if err := w.s.prepare(t.Context(), st, r, start); err != nil {
			t.Fatal(err)
		}
		st.Runs = append(st.Runs, *r)
	})
	return w
}

// row is a repository as the window sends it, with the commit that it read.
func (w *sources) row(id string, direct bool) selection {
	w.Helper()
	repo, err := git.Inspect(w.Context(), w.roots[id])
	if err != nil {
		w.Fatal(err)
	}
	return selection{ID: id, Base: "main", Head: repo.Heads["main"], Direct: direct}
}

func (w *sources) rows(ids ...string) []selection {
	w.Helper()
	list := []selection{}
	for _, id := range ids {
		list = append(list, w.row(id, id == "local"))
	}
	return list
}

func (w *sources) set(input map[string]any) (runView, error) {
	w.Helper()
	request := map[string]any{"id": "RUN", "revision": w.run().Revision}
	maps.Copy(request, input)
	v, err := w.s.Handle(w.Context(), "run.checkouts.set", encodeRun(w.T, request))
	if err != nil {
		return runView{}, err
	}
	return v.(runView), nil
}

func (w *sources) must(rows []selection, confirmed ...string) runView {
	w.Helper()
	v, err := w.set(map[string]any{"checkouts": rows, "confirmed": confirmed})
	if err != nil {
		w.Fatal(err)
	}
	return v
}

func (w *sources) run() *run {
	w.Helper()
	return stored(w.T, w.s, "RUN")
}

func (w *sources) git(dir string, args ...string) string {
	w.Helper()
	cmd := exec.CommandContext(w.Context(), "/usr/bin/git", append([]string{"-c", "user.name=Test", "-c", "user.email=test@example.org"}, args...)...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		w.Fatal(args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func (w *sources) write(dir, name string) {
	w.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(name+" of the run\n"), 0600); err != nil {
		w.Fatal(err)
	}
}

func (w *sources) review(folder string) (map[string]any, error) {
	w.Helper()
	v, err := w.s.review(w.Context(), "review.diff", encodeRun(w.T, map[string]any{"id": "RUN", "folder": folder}))
	if err != nil {
		return nil, err
	}
	return v.(map[string]any), nil
}

func named[C interface{ checkout | reviewed }](list []C, id func(C) string) string {
	names := []string{}
	for _, c := range list {
		names = append(names, id(c))
	}
	return strings.Join(names, " ")
}

func names(list []checkout) string { return named(list, func(c checkout) string { return c.ID }) }

func TestTheRepositoriesOfAStartedRunCanChange(t *testing.T) {
	w := startedRun(t)
	before := w.run()
	// The same selection changes nothing, and the agent keeps its session.
	if v := w.must(w.rows("one", "two")); v.Revision != 5 || w.run().Session != "session" {
		t.Fatal("an unchanged selection", v.summary)
	}

	v := w.must(w.rows("one", "two", "docs"))
	r := w.run()
	added, dir := v.Checkouts[2], r.Grants[2].Directory
	if names(v.Checkouts) != "one two docs" || !slices.Equal(v.Checkouts[:2], before.Checkouts) || !slices.Equal(r.Grants[:2], before.Grants) {
		t.Fatal(v.Checkouts, r.Grants)
	}
	if added != (checkout{ID: "docs", Name: "docs", Base: "main", Branch: "update/pay-318"}) || filepath.Dir(dir) != filepath.Join(w.s.Root, "checkouts") {
		t.Fatal(added, dir)
	}
	if repo, err := git.Inspect(t.Context(), dir); err != nil || repo.Branch != "update/pay-318" || repo.Identity() != r.Grants[2].Identity {
		t.Fatal("no worktree of its own", repo, err)
	}
	// An app gets its folders for a whole session, so the next message starts another one.
	if r.Session != "" || r.Tokens != 0 || len(r.Parts) != 1 || r.Parts[0].Session != "session" || v.Tokens != 700 || r.Revision != 6 || r.Since != 6 {
		t.Fatal("the session goes on with other folders", r.summary, r.Parts)
	}
	st, _, err := w.s.read()
	if err != nil {
		t.Fatal(err)
	}
	if text := r.history() + st.surroundings(r); !strings.Contains(text, "Fix the export") || !strings.Contains(text, `2 = "docs"`) {
		t.Fatal(text)
	}
	if err := w.s.resume(t.Context(), st, r); err != nil {
		t.Fatal("a run that cannot go on", err)
	}

	// A repeated request belongs to the run as it was before.
	if _, err := w.set(map[string]any{"revision": 5, "checkouts": w.rows("one")}); !errors.Is(err, stale) {
		t.Fatal(err)
	}

	// The work of a repository stays where it is when the repository leaves.
	w.write(r.Grants[1].Directory, "work")
	v = w.must(w.rows("one", "docs"))
	if names(v.Checkouts) != "one docs" || names(v.Removed) != "two" || w.run().Session != "" {
		t.Fatal(v.Checkouts, v.Removed)
	}
	// The conversation still mentions its files, so the new session has to know.
	if text := st.surroundings(w.run()); !strings.Contains(text, `1 = "docs"`) || !strings.Contains(text, "took out of this run") || !strings.HasSuffix(text, "\n\"two\"\n") {
		t.Fatal(text)
	}
	for _, path := range []string{w.s.Root, w.roots["two"]} {
		if strings.Contains(string(encodeRun(t, v)), path) {
			t.Fatal("a private path reaches the window")
		}
	}
	v = w.must(w.rows("one", "docs", "two"))
	back := w.run()
	if names(v.Checkouts) != "one docs two" || len(v.Removed) != 0 || v.Checkouts[2] != before.Checkouts[1] || back.Grants[2] != before.Grants[1] {
		t.Fatal("another start of the same repository", v.Checkouts, back.Grants)
	}
	if _, err := os.Stat(filepath.Join(back.Grants[2].Directory, "work")); err != nil {
		t.Fatal(err)
	}
	if left, err := os.ReadDir(filepath.Join(w.s.Root, "checkouts")); err != nil || len(left) != 3 {
		t.Fatal("more worktrees than repositories", left, err)
	}
}

func TestARunTakesOnlyVerifiedRepositories(t *testing.T) {
	w := startedRun(t)
	replaced, _ := setupRepository(t)
	alias := filepath.Join(filepath.Dir(replaced), "alias")
	w.git(w.roots["two"], "worktree", "add", "-q", "-b", "alias", alias)
	change(t, w.s, func(st *state) {
		st.Roots["alias"] = folder{Path: alias, Name: "alias", Identity: st.Roots["two"].Identity}
		st.Roots["replaced"] = folder{Path: replaced, Name: "replaced", Identity: st.Roots["docs"].Identity}
	})
	w.roots["alias"], w.roots["replaced"] = alias, replaced
	with := func(edit func(*selection), ids ...string) []selection {
		rows := w.rows(ids...)
		edit(&rows[len(rows)-1])
		return rows
	}
	many := w.rows("one")
	for i := range maxFolders {
		many = append(many, selection{ID: fmt.Sprint("many-", i), Base: "main", Head: many[0].Head})
	}
	kept := w.run()
	for name, c := range map[string]struct {
		want  error
		input map[string]any
	}{
		"nothing":               {invalid, map[string]any{}},
		"too many":              {invalid, map[string]any{"checkouts": many}},
		"an unknown field":      {invalid, map[string]any{"checkouts": w.rows("one"), "directConfirmed": true}},
		"another run":           {denied, map[string]any{"id": "other", "checkouts": w.rows("one")}},
		"a later revision":      {stale, map[string]any{"revision": 6, "checkouts": w.rows("one")}},
		"another primary":       {denied, map[string]any{"checkouts": w.rows("two", "one")}},
		"no primary":            {denied, map[string]any{"checkouts": w.rows("docs")}},
		"the same one twice":    {denied, map[string]any{"checkouts": w.rows("one", "docs", "docs")}},
		"the same repository":   {denied, map[string]any{"checkouts": w.rows("one", "two", "alias")}},
		"a replaced repository": {denied, map[string]any{"checkouts": w.rows("one", "replaced")}},
		"an unknown folder":     {denied, map[string]any{"checkouts": append(w.rows("one"), many[1])}},
		"an old commit":         {stale, map[string]any{"checkouts": with(func(c *selection) { c.Head = strings.Repeat("a", 40) }, "one", "docs")}},
		"no base":               {stale, map[string]any{"checkouts": with(func(c *selection) { c.Base = "" }, "one", "docs")}},
		"another base":          {denied, map[string]any{"checkouts": with(func(c *selection) { c.Base = "alias" }, "one", "two")}},
		"another place":         {denied, map[string]any{"checkouts": with(func(c *selection) { c.Direct = true }, "one", "two"), "confirmed": []string{"two"}}},
		"no consent":            {denied, map[string]any{"checkouts": w.rows("one", "local")}},
		"consent for another":   {denied, map[string]any{"checkouts": w.rows("one", "local"), "confirmed": []string{"one", "docs"}}},
	} {
		if _, err := w.set(c.input); !errors.Is(err, c.want) {
			t.Error(name, err)
		}
		if left, err := os.ReadDir(filepath.Join(w.s.Root, "checkouts")); err != nil || len(left) != 2 {
			t.Error(name, "left a worktree behind", left)
		}
		if r := w.run(); r.Revision != 5 || r.Session != "session" || !slices.Equal(r.Checkouts, kept.Checkouts) || w.s.publishing["RUN"] {
			t.Error(name, "changed the run", r.summary)
		}
	}
}

func TestRepositoriesWaitForWorkingAgents(t *testing.T) {
	w := startedRun(t)
	refused := func(name string, rows []selection) {
		t.Helper()
		if _, err := w.set(map[string]any{"checkouts": rows, "confirmed": []string{"local"}}); !errors.Is(err, busy) {
			t.Fatal(name, err)
		}
	}
	w.s.turns["RUN"] = &turn{}
	refused("during a turn", w.rows("one"))
	delete(w.s.turns, "RUN")
	if _, _, err := w.s.reservePull("RUN"); err != nil {
		t.Fatal(err)
	}
	refused("during a publication", w.rows("one"))
	w.s.release("RUN")

	// Another run works in the original folder of local.
	other := func(on bool) {
		if on {
			w.s.turns["OTHER"] = &turn{}
		} else {
			delete(w.s.turns, "OTHER")
		}
	}
	change(t, w.s, func(st *state) {
		st.Runs = append(st.Runs, run{summary: summary{ID: "OTHER"}, Grants: []grant{{Folder: "local", Directory: w.roots["local"]}}})
	})
	other(true)
	refused("in a new original folder", w.rows("one", "local"))
	if v := w.must(w.rows("one", "docs")); names(v.Checkouts) != "one docs" {
		t.Fatal(v.Checkouts)
	}
	other(false)
	w.must(w.rows("one", "local"), "local")
	w.must(w.rows("one"))
	other(true)
	refused("in an original folder that comes back", w.rows("one", "local"))
	other(false)
	if v := w.must(w.rows("one", "local"), "local"); !v.Checkouts[1].Direct || w.run().Grants[1].Directory != w.roots["local"] {
		t.Fatal(v.Checkouts)
	}
}

func TestARemovedRepositoryStartsAgainOnceItsPlaceIsGone(t *testing.T) {
	w := startedRun(t)
	w.must(append(w.rows("one", "two"), w.row("local", true)), "local")
	first := w.run()
	w.must(w.rows("one"))
	consent := map[string]any{"confirmed": []string{"two", "local"}}
	add := func(rows []selection) (runView, error) {
		t.Helper()
		consent["checkouts"] = rows
		return w.set(consent)
	}

	// It comes back as it was.
	for _, two := range []selection{{ID: "two", Base: "update/pay-318"}, {ID: "two", Base: "main", Direct: true}} {
		if _, err := add(append(w.rows("one"), two)); !errors.Is(err, denied) {
			t.Fatal("other settings than before", two, err)
		}
	}

	// Somebody works on something else in its worktree. The run has to keep sight
	// of its own work there.
	worktree := first.Grants[1].Directory
	w.write(worktree, "work")
	for _, elsewhere := range []string{"--create=elsewhere", "--detach"} {
		w.git(worktree, "switch", "-q", elsewhere)
		if _, err := add(w.rows("one", "two")); !errors.Is(err, moved) || len(w.run().Removed) != 2 {
			t.Fatal("lost sight of a worktree", elsewhere, err)
		}
	}
	w.git(worktree, "switch", "-q", "update/pay-318")
	if v := w.must(w.rows("one", "two")); v.Checkouts[1] != first.Checkouts[1] || w.run().Grants[1] != first.Grants[1] {
		t.Fatal(v.Checkouts)
	}
	w.must(w.rows("one"))
	// The branch of the earlier start keeps its commits.
	w.git(w.roots["two"], "worktree", "remove", "--force", worktree)
	v := w.must(w.rows("one", "two"))
	if now := w.run().Grants[1].Directory; v.Checkouts[1].Branch != "update/pay-318-2" || now == worktree || names(v.Removed) != "local" {
		t.Fatal(v.Checkouts, v.Removed, now)
	}

	// Uncommitted work of the agent comes back with its folder. After a commit
	// the folder starts from there.
	w.write(w.roots["local"], "work")
	v, err := add(append(w.rows("one"), selection{ID: "local", Base: "main", Direct: true}))
	if err != nil || w.run().Grants[1] != first.Grants[2] {
		t.Fatal("lost the start of the folder", v.Checkouts, err)
	}
	w.must(w.rows("one"))
	w.git(w.roots["local"], "add", "work")
	w.git(w.roots["local"], "commit", "-q", "-m", "work")
	w.write(w.roots["local"], "more")
	if _, err := add(w.rows("one", "local")); !errors.Is(err, stale) {
		t.Fatal("took over changes that are not its own", err)
	}
	if err := os.Remove(filepath.Join(w.roots["local"], "more")); err != nil {
		t.Fatal(err)
	}
	if _, err := w.set(map[string]any{"checkouts": w.rows("one", "local")}); !errors.Is(err, denied) {
		t.Fatal("opened an original folder without consent", err)
	}
	if _, err := add(w.rows("one", "local")); err != nil {
		t.Fatal(err)
	}
	if head := w.git(w.roots["local"], "rev-parse", "HEAD"); w.run().Grants[1].BaseSHA != head || head == first.Grants[2].BaseSHA || len(w.run().Removed) != 1 {
		t.Fatal(w.run().Grants, w.run().Removed)
	}
}

// act commits or publishes the work in a folder as it is now.
func (w *sources) act(method, folder string) error {
	w.Helper()
	v, err := w.review(folder)
	if err != nil {
		w.Fatal(err)
	}
	_, err = w.s.Handle(w.Context(), method, encodeRun(w.T, map[string]any{"id": "RUN", "folder": folder, "digest": v["diff"].(git.Diff).Digest, "title": "Work"}))
	return err
}

// merge brings the work in a folder into main, as an agent does. The page then reads the run again.
func (w *sources) merge(folder string) {
	w.Helper()
	if v, err := w.review(folder); err != nil {
		w.Fatal(err)
	} else if v["dirty"].(bool) {
		if err := w.act("review.commit", folder); err != nil {
			w.Fatal(err)
		}
	}
	w.git(w.roots[folder], "merge", "-q", "--no-edit", "update/pay-318")
	if _, err := w.review(""); err != nil {
		w.Fatal(err)
	}
}

func TestTheWorkOfARemovedRepositoryStaysInTheReview(t *testing.T) {
	w := startedRun(t)
	for _, dir := range w.run().directories() {
		w.write(dir, "work")
	}
	w.must(w.rows("one"))
	v, err := w.review("")
	if err != nil {
		t.Fatal(err)
	}
	rows, others := v["checkouts"].([]reviewed), v["others"].(map[string]git.Diff)
	if named(rows, func(r reviewed) string { return r.ID }) != "one two" || rows[0].Removed || !rows[1].Removed || !rows[1].Changed || !strings.Contains(others["two"].Patch, "work of the run") {
		t.Fatal(rows, others)
	}
	refused := func(state string, methods ...string) {
		t.Helper()
		for _, method := range methods {
			if err := w.act(method, "two"); !errors.Is(err, stale) {
				t.Fatal(method, "of", state, "in a repository outside the run", err)
			}
		}
	}
	worktree := w.run().Removed[0].Grant.Directory
	refused("new work", "review.commit")
	w.git(worktree, "add", "work")
	w.git(worktree, "commit", "-q", "-m", "work")
	refused("committed work", "pull.preview", "pull.create")
	change(t, w.s, func(st *state) { st.find("RUN").Removed[0].Checkout.Pull = 7 })
	for _, method := range []string{"pull.merge", "pull.draft"} {
		if _, err := w.s.openedPull(t.Context(), method, encodeRun(t, map[string]any{"id": "RUN", "folder": "two"})); !errors.Is(err, denied) {
			t.Fatal(method, "in a repository outside the run", err)
		}
	}
	// The run is merged once a merge has all of its work, wherever that is.
	w.merge("one")
	unfinished := func(where string) {
		t.Helper()
		if r := w.run(); r.Status != "In review" || !r.Checkouts[0].Merged || w.s.outcome(t.Context(), "RUN") != "In review" {
			t.Fatal(where, r.summary)
		}
	}
	unfinished("outside the run")
	unread := func(want ...string) {
		t.Helper()
		if v, err := w.review(""); err != nil || len(v["checkouts"].([]reviewed)) != 1 || !slices.Equal(v["unread"].([]string), want) {
			t.Fatal(v, err)
		}
	}
	w.git(worktree, "switch", "-q", "--detach", "main")
	unread("two")
	unfinished("behind something else")
	w.git(worktree, "switch", "-q", "update/pay-318")
	link := filepath.Join(worktree, "link")
	if err := os.Symlink("work", link); err != nil {
		t.Fatal(err)
	}
	unread("two")
	unfinished("beside something that cannot be read")
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	w.must(w.rows("one", "two"))
	w.merge("two")
	if status := w.run().Status; status != "Merged" {
		t.Fatal(status)
	}
	// Merged work, and a folder that the application may not read anymore, are no part of it.
	w.must(w.rows("one"))
	if v, err = w.review(""); err != nil || len(v["checkouts"].([]reviewed)) != 1 {
		t.Fatal(v, err)
	}
	w.write(w.run().Removed[0].Grant.Directory, "more")
	if v, err = w.review(""); err != nil || len(v["checkouts"].([]reviewed)) != 2 {
		t.Fatal("hides later work", v, err)
	}
	change(t, w.s, func(st *state) { st.Roots["two"] = folder{Path: w.roots["two"], Name: "two", Identity: "another"} })
	if v, err = w.review(""); err != nil || len(v["checkouts"].([]reviewed)) != 1 {
		t.Fatal("reads a folder without its grant", v, err)
	}
	if _, err := w.review("two"); !errors.Is(err, denied) {
		t.Fatal(err)
	}
}

func TestARunStaysMergedWithoutItsMergedRepository(t *testing.T) {
	w := startedRun(t)
	w.write(w.run().Grants[1].Directory, "work")
	w.merge("two")
	w.must(w.rows("one"))
	merged := func(when string) {
		t.Helper()
		if status := w.run().Status; status != "Merged" || w.s.outcome(t.Context(), "RUN") != "Merged" {
			t.Fatal(when, status)
		}
	}
	merged("after its only work left")

	// An original folder is part of the review only while the run works in it.
	w.must(w.rows("one", "local"), "local")
	w.write(w.roots["local"], "work")
	status := w.s.outcome(t.Context(), "RUN")
	change(t, w.s, func(st *state) { st.find("RUN").Status = status })
	if status != "In review" {
		t.Fatal(status)
	}
	w.must(w.rows("one"))
	merged("without the original folder")
	v, err := w.review("")
	if err != nil || len(v["checkouts"].([]reviewed)) != 1 {
		t.Fatal("shows a folder of the developer", v, err)
	}
	w.write(w.roots["local"], "later")
	if later, err := w.review(""); err != nil || later["diff"].(git.Diff).Digest != v["diff"].(git.Diff).Digest {
		t.Fatal("what the developer edits there changes the review", err)
	}
}

func TestAFailedChangeLeavesNothingBehind(t *testing.T) {
	w := startedRun(t)
	before := w.run()
	worktrees := func() int {
		t.Helper()
		all, err := os.ReadDir(filepath.Join(w.s.Root, "checkouts"))
		if err != nil {
			t.Fatal(err)
		}
		return len(all)
	}
	refused := func(want, err error) {
		t.Helper()
		if !errors.Is(err, want) {
			t.Fatal(err)
		}
		if branches := w.git(w.roots["docs"], "branch", "--format=%(refname:short)"); worktrees() != 2 || branches != "main" {
			t.Fatal("a worktree that no run knows", branches)
		}
		if r := w.run(); r.Revision != before.Revision || !slices.Equal(r.Checkouts, before.Checkouts) || w.s.publishing["RUN"] {
			t.Fatal(r.summary)
		}
	}

	// Git cannot keep a second worktree of this repository.
	if err := os.WriteFile(filepath.Join(w.roots["local"], ".git", "worktrees"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		_, err := w.set(map[string]any{"checkouts": append(w.rows("one", "two", "docs"), w.row("local", false))})
		refused(stale, err)
	}

	// While a worktree is made, nothing else may use the run, and another agent
	// starts in the original folder that the run is about to get.
	change(t, w.s, func(st *state) {
		st.Runs = append(st.Runs, run{summary: summary{ID: "OTHER"}, Grants: []grant{{Folder: "local", Directory: w.roots["local"]}}})
	})
	request := encodeRun(t, map[string]any{"id": "RUN", "revision": before.Revision, "checkouts": w.rows("one", "two", "docs", "local"), "confirmed": []string{"local"}})
	message := encodeRun(t, map[string]any{"id": "RUN", "revision": before.Revision})
	result := make(chan error, 1)
	go func() {
		_, err := w.s.Handle(t.Context(), "run.checkouts.set", request)
		result <- err
	}()
	for worktrees() == 2 {
		select {
		case err := <-result:
			t.Fatal("made no worktree", err)
		case <-time.After(time.Millisecond):
		}
	}
	for method, input := range map[string][]byte{"run.checkouts.set": request, "run.send": message} {
		if _, err := w.s.Handle(t.Context(), method, input); !errors.Is(err, busy) {
			t.Fatal(method, "during a change", err)
		}
	}
	w.s.mu.Lock()
	w.s.turns["OTHER"] = &turn{}
	w.s.mu.Unlock()
	refused(busy, <-result)
	delete(w.s.turns, "OTHER")
	if v := w.must(w.rows("one", "two", "docs")); v.Checkouts[2].Branch != "update/pay-318" {
		t.Fatal(v.Checkouts)
	}
}

// A folder without Git has no worktree and no history, so it joins a started run
// only as an original folder that the person confirmed.
func TestAFolderWithoutGitCanJoinAStartedRun(t *testing.T) {
	w := startedRun(t)
	path := realTemp(t)
	plain := addFolder(t, w.s, path)
	join := func(row selection, confirmed ...string) error {
		t.Helper()
		_, err := w.set(map[string]any{"checkouts": append(w.rows("one", "two"), row), "confirmed": confirmed})
		return err
	}
	here := selection{ID: plain.ID, Direct: true}
	for title, test := range map[string]struct {
		row       selection
		confirmed []string
		want      error
	}{
		"nobody confirmed it":       {here, nil, denied},
		"as if it had branches":     {selection{ID: plain.ID}, []string{plain.ID}, denied},
		"with a branch of its own":  {selection{ID: plain.ID, Direct: true, Base: "main", Head: w.row("one", true).Head}, []string{plain.ID}, stale},
		"another folder's approval": {here, []string{"docs"}, denied},
	} {
		if err := join(test.row, test.confirmed...); !errors.Is(err, test.want) {
			t.Fatal(title, err)
		}
	}
	if r := w.run(); r.Revision != 5 || r.Session != "session" || names(r.Checkouts) != "one two" {
		t.Fatal("a refused change left something", r.summary, r.Checkouts)
	}
	if err := join(here, plain.ID); err != nil {
		t.Fatal(err)
	}
	r := w.run()
	added := r.Checkouts[2]
	if added.ID != plain.ID || added.Base != "" || added.Branch != "" || !added.Direct || r.Grants[2].Directory != path || r.Session != "" || r.Since != r.Revision {
		t.Fatal(added, r.Grants[2], r.summary)
	}
	shown, err := w.review(plain.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rows := shown["checkouts"].([]reviewed); len(rows) != 3 || rows[2].Changed || shown["folder"] != plain.ID {
		t.Fatal(shown)
	}
	if err := w.act("review.commit", plain.ID); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	// It is the person's own again once removed, so the review leaves it out.
	w.must(w.rows("one", "two"))
	if shown, err = w.review(""); err != nil || len(shown["checkouts"].([]reviewed)) != 2 {
		t.Fatal(shown, err)
	}
	if _, err := w.review(plain.ID); !errors.Is(err, denied) {
		t.Fatal("a removed folder is still read", err)
	}
	// It keeps its place of work when it has become a repository in the meantime,
	// and coming back needs the same consent as joining.
	gitIn(t, path, "init", "-b", "main")
	gitIn(t, path, "commit", "--allow-empty", "-m", "base")
	if err := join(here); !errors.Is(err, denied) {
		t.Fatal("it came back without consent", err)
	}
	if err := join(here, plain.ID); err != nil {
		t.Fatal(err)
	}
	if r = w.run(); names(r.Checkouts) != "one two "+plain.ID || r.Checkouts[2].Base != "" || len(r.Removed) != 0 {
		t.Fatal(r.Checkouts, r.Removed)
	}
	// Another folder at this path is not the one that the person confirmed.
	w.must(w.rows("one", "two"))
	if err := os.Rename(path, path+"-moved"); err != nil {
		t.Fatal(err)
	}
	folderAt(t, path)
	if err := join(here, plain.ID); !errors.Is(err, denied) {
		t.Fatal("another folder took its place", err)
	}
}
