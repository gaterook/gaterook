package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/store"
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
	for _, method := range []string{"review.commit", "review.execute", "run.send"} {
		if _, err := s.Handle(ctx, method, encodeRun(t, map[string]any{"id": r.ID, "revision": 1})); !errors.Is(err, busy) {
			t.Fatal(method, "while publishing")
		}
	}
	s.releasePull(r.ID)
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
	save := encodeRun(t, map[string]any{"id": r.ID, "environment": "Dev", "digest": first.Digest, "steps": []string{"revision"}})
	if _, err := s.review(ctx, "checklist.save", save); err != nil {
		t.Fatal(err)
	}
	result = review("two")
	if result["folder"] != "two" || result["saved"].(map[string]checklist)["Dev"].Revision != 1 || first.Digest == result["diff"].(git.Diff).Digest {
		t.Fatal("checklist or selection binding", result)
	}
	if err := os.WriteFile(filepath.Join(two, "change"), []byte("secondary edits"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.review(ctx, "checklist.save", save); err == nil {
		t.Fatal("stale checklist")
	}
	result = review("one")
	if result["outdated"] != true || len(result["saved"].(map[string]checklist)) != 0 || result["diff"].(git.Diff).Digest == first.Digest {
		t.Fatal("secondary change did not invalidate review", result)
	}
	direct := review("two")["diff"].(git.Diff)
	if !strings.Contains(direct.Patch, "secondary edits") {
		t.Fatal("wrong folder", direct)
	}
	if _, err := s.review(ctx, "review.commit", encodeRun(t, map[string]any{"id": r.ID, "folder": "two", "digest": direct.Digest, "title": "Unexpected"})); err == nil {
		t.Fatal("commit in direct checkout")
	}
	delete(st.Roots, "two")
	if err := s.resume(ctx, st, r); err == nil {
		t.Fatal("revoked folder grant")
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
		result, err := s.queue(p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.queue(p); !errors.Is(err, stale) {
			t.Fatal("replayed command", err)
		}
		revision++
		return result.(summary)
	}
	if _, err := s.queue(command{ID: "run", Revision: 1, Text: "stale", Queue: true}); !errors.Is(err, stale) {
		t.Fatal("unowned draft", err)
	}
	first := submit(command{Queue: true, Text: "one", DraftID: "run", DraftRevision: 2}).Queued[0]
	second := submit(command{Queue: true, Text: "two"}).Queued[1]
	submit(command{Action: "edit", QueuedID: second.ID, Text: "edited"})
	submit(command{Action: "first", QueuedID: second.ID})
	removed := submit(command{Queue: true, Text: "remove me"}).Queued[2]
	submit(command{Action: "cancel", QueuedID: removed.ID})
	turn.finishing = true
	if _, err := s.queue(command{ID: "run", Revision: revision, Text: "late", Queue: true}); err == nil {
		t.Fatal("late queue admission")
	}
	if prompt, session, ok := s.advance(t.Context(), "run", turn); !ok || prompt != "edited" || session != "opaque" || turn.finishing {
		t.Fatal("dispatch", prompt, session, ok)
	}
	st, n, err = s.read()
	if err != nil || len(st.Drafts) != 0 || len(st.Runs[0].Messages) != 1 || len(st.Runs[0].Queued) != 1 || st.Runs[0].Queued[0] != first {
		t.Fatal("queue transition", st, err)
	}
	st.Connected["codex"] = false
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := s.advance(t.Context(), "run", turn); ok {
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
