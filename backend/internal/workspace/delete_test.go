package workspace

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/store"
)

func gone(t *testing.T, path string) bool {
	t.Helper()
	_, err := os.Lstat(path)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return err != nil
}

func TestDeletedRunLosesNoWorkUnseen(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	dir := r.directories()[0]
	change(t, s, func(st *state) {
		st.Runs = append(st.Runs, run{summary: summary{ID: "other", Status: "Stopped", Revision: 4}})
		st.Drafts = map[string]draft{r.ID: {Text: "unsent"}, "other": {Text: "stays"}, "launch": {Text: "stays"}}
	})
	call := func(method string, input map[string]any) (any, error) {
		t.Helper()
		return s.Handle(t.Context(), method, encodeRun(t, input))
	}
	lost, err := call("run.delete.preview", map[string]any{"id": r.ID})
	if err != nil || !reflect.DeepEqual(lost, []loss{{Name: "One", Files: 1}}) {
		t.Fatal(lost, err)
	}
	for title, c := range map[string]struct {
		input map[string]any
		want  error
	}{
		"a file that nobody has committed": {map[string]any{"id": r.ID, "revision": 1}, stale},
		"another revision":                 {map[string]any{"id": r.ID, "revision": 9, "unsaved": true}, stale},
		"another run":                      {map[string]any{"id": "none", "revision": 1, "unsaved": true}, denied},
		"a word too many":                  {map[string]any{"id": r.ID, "revision": 1, "unsaved": true, "force": true}, invalid},
	} {
		if _, err := call("run.delete", c.input); !errors.Is(err, c.want) {
			t.Error(title, err)
		}
	}
	whole := map[string]any{"id": r.ID, "revision": 1, "unsaved": true}
	s.turns[r.ID] = &turn{}
	if _, err := call("run.delete", whole); !errors.Is(err, busy) {
		t.Error("deleted under its agent", err)
	}
	delete(s.turns, r.ID)
	s.hold(r.ID)
	if _, err := call("run.delete", whole); !errors.Is(err, busy) {
		t.Error("deleted during a push", err)
	}
	s.release(r.ID)
	if s.Wait(); stored(t, s, r.ID) == nil || gone(t, dir) {
		t.Fatal("a refusal deleted something")
	}

	if _, err := call("run.delete", whole); err != nil {
		t.Fatal(err)
	}
	s.Wait()
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Runs) != 1 || st.Runs[0].ID != "other" || len(st.Drafts) != 2 || st.Drafts[r.ID].Text != "" || len(st.Discarded) != 0 || len(s.publishing) != 0 {
		t.Error(st.Runs, st.Drafts, st.Discarded, s.publishing)
	}
	if !gone(t, dir) || strings.Count(gitIn(t, root, "worktree", "list", "--porcelain"), "worktree ") != 1 {
		t.Error("the worktree is still there")
	}
	// Nobody has committed to its branch, so nothing is on it.
	if branches := gitIn(t, root, "branch", "--format=%(refname:short)"); branches != "develop\nmain" {
		t.Error(branches)
	}
	if _, err := call("run.delete", whole); !errors.Is(err, denied) {
		t.Error("deleted twice", err)
	}
}

func TestDeletedRunLeavesCommitsAndOriginalFolders(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	own, original := r.directories()[0], t.TempDir()
	gitIn(t, own, "add", ".")
	gitIn(t, own, "commit", "-m", "work")
	commit := gitIn(t, own, "rev-parse", "HEAD")
	// The repository has left the run since, and only folders of the developer are in it.
	foreign := filepath.Join(s.Root, "checkouts", "another-0")
	for _, dir := range []string{foreign, original} {
		if err := os.MkdirAll(filepath.Join(dir, "kept"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	change(t, s, func(st *state) {
		r := st.find(r.ID)
		r.Removed = []removed{{r.Checkouts[0], r.Grants[0]}}
		r.Checkouts = []checkout{{ID: "two", Name: "Two", Base: "main", Branch: "main", Direct: true}, {ID: "three", Name: "Three", Direct: true}, {ID: "four", Name: "Four", Base: "main", Branch: "update/four"}}
		r.Grants = []grant{{Folder: "two", Directory: original, Root: original}, {Folder: "three", Directory: original, Root: original}, {Folder: "four", Directory: foreign, Root: root}}
	})
	if lost, err := s.Handle(t.Context(), "run.delete.preview", encodeRun(t, map[string]any{"id": r.ID})); err != nil || len(lost.([]loss)) != 0 {
		t.Fatal(lost, err)
	}
	if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": r.ID, "revision": 1})); err != nil {
		t.Fatal(err)
	}
	if s.Wait(); stored(t, s, r.ID) != nil || !gone(t, own) {
		t.Error("the run or its worktree is still there")
	}
	if gitIn(t, root, "rev-parse", r.Checkouts[0].Branch) != commit {
		t.Error("lost a commit")
	}
	if gone(t, filepath.Join(original, "kept")) || gone(t, filepath.Join(foreign, "kept")) {
		t.Error("deleted a folder that was not made for the run")
	}
}

// A folder that cannot be read can hold anything, and one that is missing holds nothing.
func TestWorkThatCannotBeReadIsNamed(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, _, _ := changedRun(t, s)
	dir := r.directories()[0]
	if err := os.Remove(filepath.Join(dir, ".git")); err != nil {
		t.Fatal(err)
	}
	preview := func() any {
		t.Helper()
		lost, err := s.Handle(t.Context(), "run.delete.preview", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil {
			t.Fatal(err)
		}
		return lost
	}
	if lost := preview(); !reflect.DeepEqual(lost, []loss{{Name: "One", More: true}}) {
		t.Error(lost)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if lost := preview(); !reflect.DeepEqual(lost, []loss{}) {
		t.Error(lost)
	}
	if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": r.ID, "revision": 1})); err != nil {
		t.Error("a run without its folder stays forever", err)
	}
}

func TestWorktreesOfDeletedRunsGoAtTheNextStart(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, root, _ := changedRun(t, s)
	change(t, s, func(st *state) {
		st.Runs, st.Discarded = nil, s.worktrees(st.find(r.ID))
	})
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	s.Wait()
	st, _, err := s.read()
	if err != nil || len(st.Discarded) != 0 || !gone(t, r.directories()[0]) {
		t.Error(st.Discarded, err)
	}
	if list := gitIn(t, root, "worktree", "list", "--porcelain"); strings.Count(list, "worktree ") != 1 {
		t.Error(list)
	}
}

// kept makes a session with a file in which the app has recorded it.
func kept(t *testing.T, s *Service, agent, binding string, number int) (r record, file string) {
	t.Helper()
	id := fmt.Sprintf("0a1b2c3d-1111-4000-8000-%012d", number)
	name := map[string]string{"claude-desktop": "projects/home-session-%s/log.jsonl", "cursor": ".cursor/acp-sessions/%s/meta.json", "copilot": ".copilot/session-state/%s/events.jsonl", "antigravity": ".gemini/antigravity-cli/brain/%s/log.jsonl"}[agent]
	file = filepath.Join(filepath.Dir(agents.ProfileForBinding(s.agentProfile(), binding)), agent, fmt.Sprintf(name, id))
	if err := errors.Join(os.MkdirAll(filepath.Dir(file), 0700), os.WriteFile(file, []byte("words"), 0600)); err != nil {
		t.Fatal(err)
	}
	return record{agent, binding, binding + id}, file
}

func TestDeletedRunTakesTheRecordsOfItsAppsAlong(t *testing.T) {
	s := runWorkspace(t)
	cursor, first := kept(t, s, "cursor", "cli:cursor:", 1)
	shared, second := kept(t, s, "antigravity", "agy:", 2)
	claude, third := kept(t, s, "claude-desktop", "extra:claude:", 3)
	copilot, fourth := kept(t, s, "copilot", "copilot:", 4)
	_, foreign := kept(t, s, "cursor", "cli:cursor:", 5)
	change(t, s, func(st *state) {
		r := run{Binding: cursor.Binding, Session: cursor.Session, summary: summary{ID: "gone", Agent: "cursor", Status: "Stopped", Revision: 1}}
		// Neither app says what it used, so the usage of the run does not name their sessions.
		for _, next := range []record{shared, claude} {
			r.pick(choice{Agent: next.Agent}, next.Binding)
			s.change(&r)
			r.Session = next.Session
		}
		if len(r.Parts) != 0 || len(r.shares(nil)) != 0 {
			t.Error("shows accounts without usage", r.Parts)
		}
		// This is all that a run from before has of an earlier session.
		r.Parts = []part{{Agent: copilot.Agent, Binding: copilot.Binding, Session: copilot.Session, amount: amount{Tokens: 7}}}
		st.Runs = []run{r, {Binding: shared.Binding, Session: shared.Session, summary: summary{ID: "other", Agent: shared.Agent, Status: "Stopped", Revision: 1}}}
	})
	remove := func(id string) {
		t.Helper()
		if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": id, "revision": 1})); err != nil {
			t.Fatal(err)
		}
		s.Wait()
		if st, _, err := s.read(); err != nil || len(st.Recorded) != 0 {
			t.Fatal(st.Recorded, err)
		}
	}
	remove("gone")
	for _, file := range []string{first, third, fourth} {
		if !gone(t, filepath.Dir(file)) {
			t.Error("still there", file)
		}
	}
	if gone(t, second) || gone(t, foreign) {
		t.Error("deleted a conversation that goes on")
	}
	if remove("other"); !gone(t, second) || gone(t, foreign) {
		t.Error("kept what nobody uses any more, or deleted what nobody has deleted")
	}
}

func TestRecordsOfDeletedRunsGoAtTheNextStart(t *testing.T) {
	s := runWorkspace(t)
	one, first := kept(t, s, "cursor", "cursor:", 1)
	two, second := kept(t, s, "copilot", "copilot:", 2)
	damaged := filepath.Join(s.Root, "profiles", "copilot", ".copilot", "session-store.db")
	if err := os.WriteFile(damaged, []byte("no database, but a file that is long enough for one"), 0600); err != nil {
		t.Fatal(err)
	}
	change(t, s, func(st *state) {
		st.Runs = []run{{Binding: one.Binding, Session: one.Session, Left: []record{two}, summary: summary{ID: "gone", Agent: one.Agent, Status: "Stopped", Revision: 1}}}
	})
	left := func(want ...record) {
		t.Helper()
		s.Wait()
		if st, _, err := s.read(); err != nil || len(st.Runs) != 0 || !slices.Equal(st.Recorded, want) {
			t.Fatal(st.Runs, st.Recorded, err)
		}
	}
	start := func(want ...record) {
		t.Helper()
		if err := s.Recover(); err != nil {
			t.Fatal(err)
		}
		left(want...)
	}
	// GateRook ends at the moment of the deletion.
	present := s.Ctx
	ended, end := context.WithCancel(present)
	end()
	s.Ctx = ended
	if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": "gone", "revision": 1})); err != nil {
		t.Fatal(err)
	}
	if left(two, one); gone(t, first) || gone(t, second) {
		t.Fatal("this deletion was not interrupted")
	}
	s.Ctx = present
	if start(two); !gone(t, first) || !gone(t, second) {
		t.Error("one thing that cannot be deleted stops all others")
	}
	if err := os.Remove(damaged); err != nil {
		t.Fatal(err)
	}
	start()
}

// Earlier builds left records that no run knows. They go at one start, and what a run knows stays.
func TestRecordsWithoutARunGoOnce(t *testing.T) {
	s := runWorkspace(t)
	present, one := kept(t, s, "cursor", "cli:cursor:", 1)
	left, two := kept(t, s, "antigravity", "agy:", 2)
	counted, three := kept(t, s, "copilot", "extra:copilot:", 3)
	var others [3]string
	leave := func() {
		for i, binding := range []string{"cli:cursor:", "agy:", "claude:"} {
			_, others[i] = kept(t, s, []string{"cursor", "antigravity", "claude-desktop"}[i], binding, 4+i)
		}
	}
	start := func(waiting int, stay ...string) {
		t.Helper()
		if err := s.Recover(); err != nil {
			t.Fatal(err)
		}
		// A session of this moment is not in the state yet.
		_, young := kept(t, s, "cursor", "cli:cursor:", 9)
		s.Wait()
		if st, _, err := s.read(); err != nil || len(st.Recorded) != waiting {
			t.Fatal(st.Recorded, err)
		}
		for _, file := range []string{one, two, three, young} {
			if gone(t, file) {
				t.Fatal("deleted a conversation that goes on", file)
			}
		}
		for _, file := range others {
			if gone(t, file) == slices.Contains(stay, file) {
				t.Error("deleted", gone(t, file), file)
			}
		}
		if err := os.RemoveAll(filepath.Dir(young)); err != nil {
			t.Fatal(err)
		}
	}
	leave()
	// The state is a new one here. The records can belong to another one that comes back.
	db, err := store.Open(filepath.Join(s.Root, "new"), "test", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s.DB = db
	start(0, others[:]...)
	change(t, s, func(st *state) {
		st.Runs = []run{{Binding: present.Binding, Session: present.Session, Left: []record{left}, summary: summary{ID: "one", Agent: present.Agent, Status: "Stopped"},
			Parts: []part{{Agent: counted.Agent, Binding: counted.Binding, Session: counted.Session}}}}
	})
	start(0, others[:]...)

	earlier := func() { change(t, s, func(st *state) { st.Cleared = false }) }
	earlier()
	// Without its database nobody can tell the subagents of Antigravity. The others do not wait.
	start(0, others[1])
	summaries, err := sql.Open("sqlite", filepath.Join(s.Root, "profiles/antigravity/.gemini/antigravity-cli/conversation_summaries.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := summaries.Exec("CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT)"); err != nil {
		t.Fatal(err)
	}
	summaries.Close()
	start(0)
	// From now on GateRook writes down what will have no run. It does not look again.
	leave()
	start(0, others[:]...)

	earlier()
	life := s.Ctx
	ended, end := context.WithCancel(life)
	end()
	s.Ctx = ended
	start(2, others[:]...)
	s.Ctx = life
	start(0)
}

// pictureParts lists what the store has of pictures.
func pictureParts(t *testing.T, s *Service) []string {
	t.Helper()
	parts, err := s.DB.Names("picture/")
	if err != nil {
		t.Fatal(err)
	}
	return parts
}

func TestDeletedRunTakesItsPicturesAlong(t *testing.T) {
	s := runWorkspace(t)
	change(t, s, func(st *state) { st.Connected["codex"], st.Bindings["codex"] = true, "codex account" })
	say := func(method string, input map[string]any, picture string) string {
		t.Helper()
		input["text"], input["files"] = "What is wrong here?", []string{picture}
		v, err := s.direct(t.Context(), method, encodeRun(t, input), oneModel("codex account"), func(context.Context, agents.Request, func(agents.Event)) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		s.jobs.Wait()
		return v.(summary).ID
	}
	// The store keeps a large picture in parts.
	large := padded(t, picturePart+1)
	first, second, foreign := pasted(t, s, large), pasted(t, s, pngOf(t, 3, 3)), pasted(t, s, large)
	id := say("run.start", map[string]any{"agent": "codex", "mode": "manual"}, first)
	say("run.send", map[string]any{"id": id, "revision": stored(t, s, id).Revision}, second)
	say("run.start", map[string]any{"agent": "codex", "mode": "manual"}, foreign)
	remove := func(revision int64) error {
		_, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": id, "revision": revision}))
		s.Wait()
		return err
	}
	if err := remove(99); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	if parts := pictureParts(t, s); len(parts) != 5 {
		t.Fatal("the conversations did not keep their pictures, or a refusal deleted one", parts)
	}
	if err := remove(stored(t, s, id).Revision); err != nil {
		t.Fatal(err)
	}
	if parts := pictureParts(t, s); !slices.Equal(parts, []string{pictureRecord(foreign, 0), pictureRecord(foreign, picturePart)}) {
		t.Error("kept a picture of the deleted chat, or deleted that of another one", parts)
	}
	if _, _, err := showPicture(t, s, first); !errors.Is(err, fileChanged) {
		t.Error("shows a picture of a deleted chat", err)
	}
	if _, data, err := showPicture(t, s, foreign); err != nil || !bytes.Equal(data, large) {
		t.Error("the other chat lost its picture", err)
	}
}

// A run that began from an idea shows the picture under the ID of the idea.
func TestDeletedRunLeavesPicturesThatSomethingElseShows(t *testing.T) {
	s := runWorkspace(t)
	for _, id := range []string{"own", "shared", "waiting", "away", "begun"} {
		s.keepPicture(id, agents.Picture{Type: "image/png", Data: padded(t, picturePart+1)})
	}
	change(t, s, func(st *state) {
		st.Runs = []run{
			{summary: summary{ID: "one", Status: "Stopped", Revision: 1}, Messages: []message{
				{Role: "You", Files: []string{"a.png", "notes.md", "b.png"}, Pictures: []string{"own", "", "shared"}}, {Role: "codex", Text: "Done."},
				{Role: "You", Files: []string{"c.png", "d.png", "e.png"}, Pictures: []string{"waiting", "away", "begun"}}}},
			{summary: summary{ID: "two", Status: "Stopped", Revision: 1}, Messages: []message{{Role: "You", Files: []string{"b.png"}, Pictures: []string{"shared"}}}},
		}
	})
	if err := s.jot(func(b *notebook) error {
		b.Open = []idea{{ID: "waiting", Picture: true}}
		b.Past = []pastIdea{{idea: idea{ID: "away", Picture: true}, How: goneAway}, {idea: idea{ID: "begun", Picture: true}, How: goneBegun}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	remove := func(id string, stay ...string) {
		t.Helper()
		if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": id, "revision": 1})); err != nil {
			t.Fatal(err)
		}
		s.Wait()
		var want []string
		for _, id := range stay {
			want = append(want, pictureRecord(id, 0), pictureRecord(id, picturePart))
		}
		if parts := pictureParts(t, s); !slices.Equal(parts, want) {
			t.Errorf("after the deletion of %s: %q", id, parts)
		}
	}
	remove("one", "away", "shared", "waiting")
	remove("two", "away", "waiting")
}

// Earlier builds left the pictures of deleted runs. They go at one start, and what somebody can
// still look at stays.
func TestPicturesOfRunsThatAreGoneGoOnce(t *testing.T) {
	s := runWorkspace(t)
	keep := func(ids ...string) {
		for _, id := range ids {
			if err := s.keepPicture(id, agents.Picture{Type: "image/png", Data: padded(t, picturePart+1)}); err != nil {
				t.Fatal(err)
			}
		}
	}
	start := func(cleared bool, stay ...string) {
		t.Helper()
		if err := s.Recover(); err != nil {
			t.Fatal(err)
		}
		s.Wait()
		var want []string
		for _, id := range stay {
			want = append(want, pictureRecord(id, 0), pictureRecord(id, picturePart))
		}
		if parts := pictureParts(t, s); !slices.Equal(parts, want) {
			t.Errorf("%q", parts)
		}
		if st, _, err := s.read(); err != nil || st.PicturesCleared != cleared {
			t.Error("looks again, or not any more", st.PicturesCleared, err)
		}
	}
	keep("away", "begun", "left", "queued", "sent", "waiting")
	change(t, s, func(st *state) {
		st.PicturesCleared = false
		st.Runs = []run{{
			// This message goes to an agent once the developer lets it.
			summary:  summary{ID: "one", Status: "Stopped", Revision: 1, Queued: []queued{{ID: "next", Text: "It looks like this", Files: []string{"notes.md", "b.png"}, Pictures: []string{"", "queued"}}}},
			Messages: []message{{Role: "You", Files: []string{"a.png"}, Pictures: []string{"sent"}}},
		}}
	})
	ideas := notebook{Open: []idea{{ID: "waiting", Picture: true}}, Past: []pastIdea{{idea: idea{ID: "away", Picture: true}, How: goneAway}, {idea: idea{ID: "begun", Picture: true}, How: goneBegun}}}

	// Without the ideas nobody can tell which pictures are theirs.
	if err := s.DB.Put(ideasKey, 0, "damaged"); err != nil {
		t.Fatal(err)
	}
	start(false, "away", "begun", "left", "queued", "sent", "waiting")
	if err := s.DB.Put(ideasKey, 1, ideas); err != nil {
		t.Fatal(err)
	}
	// GateRook ends before they are gone.
	present := s.Ctx
	ended, end := context.WithCancel(present)
	end()
	s.Ctx = ended
	start(false, "away", "begun", "left", "queued", "sent", "waiting")
	s.Ctx = present
	// It can also end between the parts of one.
	if err := s.DB.Drop(pictureRecord("left", 0)); err != nil {
		t.Fatal(err)
	}
	start(true, "away", "queued", "sent", "waiting")
	// From now on pictures go with their run, so nobody looks for them again.
	keep("later")
	start(true, "away", "later", "queued", "sent", "waiting")

	// Ideas that nobody can read keep no chat from its deletion.
	if err := s.DB.Put(ideasKey, 2, "damaged"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Handle(t.Context(), "run.delete", encodeRun(t, map[string]any{"id": "one", "revision": 1})); err != nil {
		t.Fatal(err)
	}
	start(true, "away", "later", "waiting")
}
