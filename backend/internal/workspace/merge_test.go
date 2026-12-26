package workspace

import (
	"context"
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

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

// worked is a run with one changed file, and a stand-in for its agent.
type worked struct {
	*testing.T
	s                    *Service
	root, folder, branch string
}

func workedRun(t *testing.T) *worked {
	t.Helper()
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	change(t, s, func(st *state) {
		st.Connected["codex"], st.Bindings["codex"] = true, "codex account"
		r := st.find(r.ID)
		r.Agent, r.Mode, r.Binding, r.Session = "codex", "bypass", "codex account", "session"
	})
	t.Cleanup(s.Wait)
	return &worked{t, s, root, r.directories()[0], r.Checkouts[0].Branch}
}

// commit writes a file and commits it alone.
func (w *worked) commit(dir, name string) string {
	w.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(name+"\n"), 0600); err != nil {
		w.Fatal(err)
	}
	gitIn(w.T, dir, "add", name)
	gitIn(w.T, dir, "commit", "-q", "-m", name)
	return gitIn(w.T, dir, "rev-parse", "HEAD")
}

func (w *worked) run() *run { return stored(w.T, w.s, "safe123") }

// give sends a command the way the page does. The agent does its work in the turn that this
// starts, and give returns after the turn.
func (w *worked) give(method string, input map[string]any, work func(agents.Request)) error {
	w.Helper()
	request := map[string]any{"id": "safe123", "revision": w.run().Revision}
	maps.Copy(request, input)
	_, err := w.s.direct(w.Context(), method, encodeRun(w.T, request), oneModel("codex account"), func(_ context.Context, req agents.Request, _ func(agents.Event)) error {
		work(req)
		return nil
	})
	w.s.jobs.Wait()
	return err
}

func (w *worked) shown() (reviewed, string) {
	w.Helper()
	v, err := w.s.review(w.Context(), "review.diff", encodeRun(w.T, map[string]any{"id": "safe123"}))
	if err != nil {
		w.Fatal(err)
	}
	return v.(map[string]any)["checkouts"].([]reviewed)[0], v.(map[string]any)["diff"].(git.Diff).Patch
}

// has compares the files of the review with those that the run has changed.
func (w *worked) has(want ...string) reviewed {
	w.Helper()
	row, patch := w.shown()
	for _, name := range []string{"work", "other", "more", "again"} {
		if strings.Contains(patch, "b/"+name) != slices.Contains(want, name) {
			w.Fatalf("want %v:\n%s", want, patch)
		}
	}
	return row
}

// The button only asks. The agent works in the conversation with the rights of the run, and
// afterwards the developer can go on there, wherever the agent has left its folder.
func TestAMergeIsATurnOfTheAgent(t *testing.T) {
	w := workedRun(t)
	change(t, w.s, func(st *state) { st.Drafts["safe123"] = draft{Text: "a note", Revision: 3} })
	idle := func(agents.Request) { t.Error("a turn began") }
	for name, test := range map[string]struct {
		input map[string]any
		want  error
	}{
		"no branch":             {map[string]any{"targets": map[string]string{}}, invalid},
		"an unknown branch":     {map[string]any{"targets": map[string]string{"one": "missing"}}, stale},
		"something of a branch": {map[string]any{"targets": map[string]string{"one": "main^{tree}"}}, stale},
		"its own branch":        {map[string]any{"targets": map[string]string{"one": w.branch}}, stale},
		"another repository":    {map[string]any{"targets": map[string]string{"one": "main", "two": "main"}}, stale},
		"a later run":           {map[string]any{"targets": map[string]string{"one": "main"}, "revision": 9}, stale},
	} {
		if err := w.give("run.merge", test.input, idle); !errors.Is(err, test.want) {
			t.Fatal(name, err)
		}
	}

	// As many agents work as may. Finished work can be merged all the same.
	for i := range maxTurns {
		w.s.turns[fmt.Sprint("other", i)] = &turn{}
	}
	press := map[string]any{"targets": map[string]string{"one": "main"}, "revision": w.run().Revision}
	if err := w.give("run.send", map[string]any{"text": "Go on", "draftID": "safe123", "draftRevision": 3}, idle); !errors.Is(err, busy) {
		t.Fatal("another turn", err)
	}
	merged := ""
	if err := w.give("run.merge", press, func(req agents.Request) {
		if req.Session != "session" || !slices.Equal(req.Directories, []string{w.folder}) || !req.Commands() || req.Confirm == nil {
			t.Errorf("%+v", req)
		}
		if !strings.HasPrefix(req.Prompt, "Merge these changes into main.\n") || !strings.Contains(req.Prompt, `- root 0, "One": merge "update/safe123" into "main"`) {
			t.Error(req.Prompt)
		}
		if !w.s.mu.TryLock() {
			t.Error("the workspace waits for the merge")
		} else {
			w.s.mu.Unlock()
		}
		// Somebody else was faster, so the agent merges on the commit of main and stays there.
		w.commit(w.folder, "work")
		w.commit(w.root, "other")
		gitIn(t, w.folder, "switch", "-q", "--detach", "main")
		gitIn(t, w.folder, "merge", "-q", "--no-edit", w.branch)
		merged = gitIn(t, w.folder, "rev-parse", "HEAD")
		gitIn(t, w.root, "merge", "-q", "--ff-only", merged)
	}); err != nil {
		t.Fatal(err)
	}
	clear(w.s.turns)
	r := w.run()
	if r.Status != "Merged" || !r.Checkouts[0].Merged || r.Checkouts[0].Into != "main" || r.Messages[len(r.Messages)-1].Text != "Merge these changes into main." {
		t.Fatal(r.summary, r.Messages)
	}
	if st, _, err := w.s.read(); err != nil || st.Drafts["safe123"].Text != "a note" {
		t.Fatal("lost what the developer was writing", err)
	}
	if row := w.has("work"); !row.Merged || row.Into != "main" || row.Head != merged || row.Dirty {
		t.Fatal(row)
	}
	if err := w.give("run.merge", press, idle); !errors.Is(err, stale) {
		t.Fatal("one press, two merges", err)
	}

	// The next message brings the folder back to the branch, with what was merged.
	change(t, w.s, func(st *state) { delete(st.Drafts, "safe123"); st.find("safe123").Mode = "manual" })
	if err := w.give("run.send", map[string]any{"text": "Once more"}, func(req agents.Request) {
		if now := gitIn(t, w.folder, "branch", "--show-current"); now != w.branch || gitIn(t, w.folder, "rev-parse", "HEAD") != merged {
			t.Error("the new work has no branch", now)
		}
		if strings.Contains(req.Prompt, "branch of this run") {
			t.Error(req.Prompt)
		}
		w.commit(w.folder, "more")
	}); err != nil {
		t.Fatal("the next message", err)
	}
	if row := w.has("more"); row.Merged || w.run().Status != "In review" {
		t.Fatal(row, w.run().Status)
	}
	// A merge gets no more rights than any other work.
	if err := w.give("run.merge", map[string]any{"targets": map[string]string{"one": "main"}}, func(req agents.Request) {
		if req.Commands() || req.Confirm == nil {
			t.Error("a merge skips the approvals of the run")
		}
	}); err != nil {
		t.Fatal(err)
	}
	if row := w.has("more"); row.Merged || w.run().Status != "In review" {
		t.Fatal("believes a merge that nobody made", row, w.run().Status)
	}
}

func TestAMergeCountsWhoeverMadeIt(t *testing.T) {
	gittest.Full(t)
	w := workedRun(t)
	w.commit(w.folder, "work")
	is := func(status string, into string) {
		t.Helper()
		if row, _ := w.shown(); row.Into != into || row.Merged != (into != "") || row.Done != row.Merged {
			t.Fatal(row)
		}
		if r := w.run(); r.Status != status || r.Checkouts[0].Into != into {
			t.Fatal(r.Status, r.Checkouts)
		}
	}
	is("In review", "")
	// Somebody uses a terminal.
	mergeInto(t, w.root, w.branch, "develop")
	is("Merged", "develop")
	mergeInto(t, w.root, w.branch, "main")
	is("Merged", "main")
	w.has("work")
	// The run follows main without work of its own, for example to answer a question. Git keeps
	// only the second in which a branch moved, so the work of the other one is an hour old.
	other := exec.CommandContext(t.Context(), "/usr/bin/git", "commit", "-q", "--only", "-m", "other", "--", "other")
	if err := os.WriteFile(filepath.Join(w.root, "other"), []byte("other\n"), 0600); err != nil {
		t.Fatal(err)
	}
	gitIn(t, w.root, "add", "other")
	other.Dir, other.Env = w.root, []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, fmt.Sprintf("GIT_COMMITTER_DATE=@%d +0000", time.Now().Add(-time.Hour).Unix())}
	if out, err := other.CombinedOutput(); err != nil {
		t.Fatal(string(out), err)
	}
	gitIn(t, w.folder, "merge", "-q", "--ff-only", "main")
	is("Merged", "main")
	w.has()
	// Git forgets in time how its branches moved.
	if err := os.RemoveAll(filepath.Join(w.root, ".git", "logs")); err != nil {
		t.Fatal(err)
	}
	is("Merged", "main")
	// Work that only took over newer commits shows no work of others.
	w.commit(w.root, "again")
	w.commit(w.folder, "more")
	gitIn(t, w.folder, "merge", "-q", "--no-edit", "main")
	change(t, w.s, func(st *state) { st.find("safe123").Status = "In review" })
	if row := w.has("more"); row.Merged {
		t.Fatal(row)
	}
}

func TestAMergeNamesEachRepositoryWithItsBranch(t *testing.T) {
	w := startedRun(t)
	gitIn(t, w.roots["two"], "branch", "develop")
	_, own, err := startMerge(t.Context(), encodeRun(t, map[string]any{"id": "RUN", "revision": 5, "targets": map[string]string{"two": "develop", "one": "main"}}))
	if err != nil {
		t.Fatal(err)
	}
	prompt, said, err := own(w.run(), time.Now())
	if err != nil || len(said) != 1 || said[0].Text != "Merge these changes: one into main, two into develop." {
		t.Fatal(said, err)
	}
	if !strings.Contains(prompt, `- root 0, "one": merge "update/pay-318" into "main"`+"\n"+`- root 1, "two": merge "update/pay-318" into "develop"`) {
		t.Fatal(prompt)
	}
}

// Nothing that the agent or the developer does with Git ends a conversation.
func TestAMessageGetsThroughFromAnyCommit(t *testing.T) {
	gittest.Full(t)
	w := workedRun(t)
	const hint = `The folder of "One" does not have the work of "update/safe123", the branch of this run`
	send := func(name string, told bool) {
		t.Helper()
		if err := w.give("run.send", map[string]any{"text": "Go on"}, func(req agents.Request) {
			if strings.Contains(req.Prompt, hint) != told {
				t.Error(name, req.Prompt)
			}
		}); err != nil {
			t.Fatal(name, err)
		}
	}
	w.commit(w.folder, "work")
	gitIn(t, w.folder, "switch", "-q", "--detach", "main")
	if err := os.WriteFile(filepath.Join(w.folder, "loose"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	send("open changes elsewhere", true)
	if err := os.Remove(filepath.Join(w.folder, "loose")); err != nil {
		t.Fatal(err)
	}
	send("a clean folder elsewhere", false)
	w.has("work")
	gitIn(t, w.folder, "switch", "-q", "--detach")
	gitIn(t, w.root, "switch", "-q", w.branch)
	send("the developer tries the branch", false)
	if now := gitIn(t, w.root, "branch", "--show-current"); now != w.branch {
		t.Fatal("took the branch away from the developer", now)
	}
	w.has("work")
	gitIn(t, w.root, "switch", "-q", "main")

	before := w.run()
	if err := os.Rename(w.folder, w.folder+"-moved"); err != nil {
		t.Fatal(err)
	}
	if err := w.give("run.send", map[string]any{"text": "Go on"}, func(agents.Request) { t.Error("a turn began") }); !errors.Is(err, strayed) {
		t.Fatal("a folder that is gone", err)
	}
	if now := w.run(); now.Revision != before.Revision || len(now.Messages) != len(before.Messages) {
		t.Fatal(now.summary)
	}
}

func TestWorkInTheFolderOfTheDeveloperGoesOnAfterACommit(t *testing.T) {
	w := startedRun(t)
	w.must(append(w.rows("one", "two"), w.row("local", true)), "local")
	local := w.roots["local"]
	resume := func() error {
		st, _, err := w.s.read()
		if err != nil {
			t.Fatal(err)
		}
		return w.s.resume(t.Context(), st, st.find("RUN"))
	}
	files := func(want bool) {
		t.Helper()
		if v, err := w.review("local"); err != nil || strings.Contains(v["diff"].(git.Diff).Patch, "b/work") != want {
			t.Fatal(v, err)
		}
	}
	w.write(local, "work")
	files(true)
	w.git(local, "add", "work")
	w.git(local, "commit", "-q", "-m", "work")
	if err := resume(); err != nil {
		t.Fatal(err)
	}
	// What is committed there has arrived.
	files(false)
	for _, elsewhere := range [][]string{{"switch", "-q", "-c", "other"}, {"switch", "-q", "--detach"}} {
		w.git(local, elsewhere...)
		if err := resume(); !errors.Is(err, strayed) {
			t.Fatal("the developer allowed edits on main", elsewhere, err)
		}
	}
	w.git(local, "switch", "-q", "main")
	w.git(local, "reset", "-q", "--hard", "HEAD~1")
	if err := resume(); err != nil {
		t.Fatal(err)
	}
}
