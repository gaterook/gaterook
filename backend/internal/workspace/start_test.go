package workspace

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

type inspection = func(context.Context, string, ...string) agents.App

// startable is a workspace with a project of one repository, and what the window sends to start a run there.
func startable(t *testing.T) (*Service, string, command) {
	t.Helper()
	s := twoApps(t, run{})
	t.Cleanup(s.jobs.Wait)
	root, head := setupRepository(t)
	repository, err := git.Inspect(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	rewrite(t, s, func(st *state) {
		st.Runs = nil
		st.Roots["one"] = folder{Path: root, Name: "One", Identity: repository.Identity()}
		st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{"one"}}}
	})
	return s, root, command{Agent: "codex", Model: "gpt", Effort: "high", Mode: "manual", Text: "Cancel the order", Project: "project", ProjectRevision: 1, Branch: "update/cancel-the-order", Checkouts: []selection{{ID: "one", Base: "main", Head: head}}}
}

func rewrite(t *testing.T, s *Service, fn func(*state)) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	fn(st)
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
}

func branchNames(t *testing.T, root string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "/usr/bin/git", "for-each-ref", "--format=%(refname:short)", "refs/heads")
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join(strings.Fields(string(out)), " ")
}

func neverStarts(t *testing.T) func(context.Context, agents.Request, func(agents.Event)) error {
	return func(context.Context, agents.Request, func(agents.Event)) error {
		t.Error("an agent got the message")
		return nil
	}
}

// Nothing that the window or anybody else changes while the checks and Git are at work gets past them. A run that does
// not start leaves no worktree, no branch and no record, and the agent hears nothing.
func TestARefusedStartLeavesNothing(t *testing.T) {
	gittest.Full(t)
	during := func(fn func(t *testing.T, s *Service)) func(*testing.T, *Service) inspection {
		return func(t *testing.T, s *Service) inspection {
			return func(ctx context.Context, id string, selected ...string) agents.App {
				fn(t, s)
				return oneModel("codex account")(ctx, id, selected...)
			}
		}
	}
	for name, test := range map[string]struct {
		inspect func(*testing.T, *Service) inspection
		ticket  string
		want    error
	}{
		"another account is signed in": {func(*testing.T, *Service) inspection { return oneModel("somebody else") }, "", denied},
		"no access to the ticket":      {during(func(*testing.T, *Service) {}), "gone.1.2.3", denied},
		"the draft changed": {during(func(t *testing.T, s *Service) {
			if _, err := s.Handle(t.Context(), "draft.save", encodeRun(t, map[string]any{"id": "launch", "draft": draft{Text: "Something else"}})); err != nil {
				t.Error(err)
			}
		}), "", stale},
		"the project changed": {during(func(t *testing.T, s *Service) { rewrite(t, s, func(st *state) { st.Projects[0].Revision++ }) }), "", stale},
		"the folder was taken back": {during(func(t *testing.T, s *Service) {
			rewrite(t, s, func(st *state) { delete(st.Roots, "one") })
		}), "", denied},
		"the app was disconnected": {during(func(t *testing.T, s *Service) {
			rewrite(t, s, func(st *state) { st.Connected["codex"] = false })
		}), "", stale},
	} {
		t.Run(name, func(t *testing.T) {
			s, root, start := startable(t)
			start.Ticket = test.ticket
			if _, err := s.direct(t.Context(), "run.start", encodeRun(t, start), test.inspect(t, s), neverStarts(t)); err == nil || err.Error() != test.want.Error() {
				t.Fatal(err)
			}
			st, _, err := s.read()
			if err != nil || len(st.Runs) != 0 || len(st.Assignments) != 0 || len(s.turns) != 0 {
				t.Fatal("a refused run stayed", err, st.Runs)
			}
			if left, err := os.ReadDir(filepath.Join(s.Root, "checkouts")); err == nil && len(left) != 0 {
				t.Fatal("a refused run left a worktree", left)
			}
			if got := branchNames(t, root); got != "main" {
				t.Fatal("a refused run left a branch", got)
			}
		})
	}
}

// The preparation of a run takes the lock of the workspace itself, so a start that held it would never end here.
func TestAStartedRun(t *testing.T) {
	gittest.Full(t)
	s, root, start := startable(t)
	started := make(chan agents.Request, 1)
	begin := func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
		started <- req
		emit(agents.Event{Kind: "message", Text: "Done."})
		return nil
	}
	if _, err := s.direct(t.Context(), "run.start", encodeRun(t, start), oneModel("codex account"), begin); err != nil {
		t.Fatal(err)
	}
	req := <-started
	s.jobs.Wait()
	r := storedRun(t, s)
	if !strings.HasPrefix(req.Prompt, "Cancel the order") || req.Directory != filepath.Join(s.Root, "checkouts", r.ID+"-0") || r.Branch != "update/cancel-the-order" || r.Messages[0].Text != "Cancel the order" {
		t.Fatal(req.Prompt, req.Directory, r.summary)
	}
	if got := branchNames(t, root); got != "main update/cancel-the-order" {
		t.Fatal(got)
	}
	// A second press of the same button names the same branch. Its run goes, and the work of the first one stays.
	if _, err := s.direct(t.Context(), "run.start", encodeRun(t, start), oneModel("codex account"), neverStarts(t)); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	if got := branchNames(t, root); got != "main update/cancel-the-order" || storedRun(t, s).ID != r.ID {
		t.Fatal("the first run lost its branch", got)
	}
}

// A message that nobody may take changes nothing. The window has it, and gives it back to the developer.
func TestARefusedMessageIsNotTaken(t *testing.T) {
	earlier := run{Binding: "codex account", Session: "opaque", Messages: []message{{Role: "You", Text: "Cancel the order"}, {Role: "codex", Text: "Done."}},
		summary: summary{ID: "run", Agent: "codex", Mode: "manual", Revision: 4, Status: "In review", Ticket: "gone.1.2.3"}}
	for name, test := range map[string]struct {
		ticket  string
		account string
	}{
		"no access to the ticket":      {"gone.1.2.3", "codex account"},
		"another account is signed in": {"", "somebody else"},
		"neither":                      {"gone.1.2.3", "somebody else"},
	} {
		t.Run(name, func(t *testing.T) {
			r := earlier
			r.Ticket = test.ticket
			s := twoApps(t, r)
			rewrite(t, s, func(st *state) { st.Drafts["run"] = draft{Text: "And the refund", Revision: 3} })
			send := command{ID: "run", Revision: 4, DraftID: "run", DraftRevision: 3, Text: "And the refund"}
			if _, err := s.direct(t.Context(), "run.send", encodeRun(t, send), oneModel(test.account), neverStarts(t)); err == nil || err.Error() != denied.Error() {
				t.Fatal(err)
			}
			st, _, err := s.read()
			if err != nil {
				t.Fatal(err)
			}
			if got := st.Runs[0]; len(got.Messages) != 2 || got.Revision != 4 || got.Status != "In review" || st.Drafts["run"].Text != "And the refund" || len(s.turns) != 0 {
				t.Fatal("the message was taken", got.summary, got.Messages)
			}
		})
	}
}
