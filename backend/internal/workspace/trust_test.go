package workspace

import (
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

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// pickFolder adds a folder the way the desktop does and returns its ID.
func pickFolder(t *testing.T, s *Service, root string) string {
	t.Helper()
	return addFolder(t, s, root).ID
}

func answerTrust(t *testing.T, s *Service, id string, trusted bool) error {
	t.Helper()
	_, err := s.Handle(t.Context(), "repository.trust", encodeRun(t, map[string]any{"id": id, "trusted": trusted}))
	return err
}

func knownFolders(t *testing.T, s *Service, ids ...string) []knownFolder {
	t.Helper()
	input := map[string]any{}
	if len(ids) != 0 {
		input["ids"] = ids
	}
	list, err := s.Handle(t.Context(), "repository.folders", encodeRun(t, input))
	if err != nil {
		t.Fatal(err)
	}
	return list.([]knownFolder)
}

// namedRepository makes a repository in a folder with this name.
func namedRepository(t *testing.T, name string) string {
	t.Helper()
	root, _ := setupRepository(t)
	named := filepath.Join(root+"-home", name)
	if err := errors.Join(os.MkdirAll(filepath.Dir(named), 0700), os.Rename(root, named)); err != nil {
		t.Fatal(err)
	}
	return named
}

func TestTheAnswerAboutAFolderIsKept(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	t.Setenv("HOME", filepath.Dir(s.Root))
	root := namedRepository(t, "orders")
	t.Setenv("HOME", filepath.Dir(root))
	id := pickFolder(t, s, root)
	if got := knownFolders(t, s, id); len(got) != 1 || got[0].ID != id || got[0].Name != "orders" || got[0].Place != filepath.Join("~", "orders") || got[0].Trusted != nil {
		t.Fatalf("%+v", got)
	}
	for _, body := range []string{
		`{}`, `{"id":"` + id + `"}`, `{"id":"` + id + `","trusted":null}`, `{"id":"` + id + `","trusted":"yes"}`, `{"id":"` + id + `","trusted":true,"path":"/"}`,
	} {
		if _, err := s.Handle(t.Context(), "repository.trust", []byte(body)); !errors.Is(err, invalid) {
			t.Fatal("accepted", body, err)
		}
	}
	for _, id := range []string{"", "forged", root} {
		if err := answerTrust(t, s, id, true); !errors.Is(err, denied) {
			t.Fatal("trusted an unknown folder", id, err)
		}
		if _, err := s.Handle(t.Context(), "repository.folders", encodeRun(t, map[string]any{"ids": []string{id}})); !errors.Is(err, denied) {
			t.Fatal("described an unknown folder", id, err)
		}
	}
	for _, trusted := range []bool{true, false, true} {
		if err := answerTrust(t, s, id, trusted); err != nil {
			t.Fatal(err)
		}
		// The answer outlives a restart and choosing the same folder again.
		again := &Service{Root: s.Root, DB: s.DB, Ctx: t.Context()}
		if err := again.Recover(); err != nil {
			t.Fatal(err)
		}
		if pickFolder(t, again, root) != id {
			t.Fatal("the same folder got another identifier")
		}
		if got := knownFolders(t, again, id); got[0].Trusted == nil || *got[0].Trusted != trusted {
			t.Fatalf("%+v", got)
		}
	}
}

func TestSettingsListsFoldersOfProjectsAndThoseWithAnAnswer(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	ids := map[string]string{}
	for _, name := range []string{"web", "Orders", "cache", "drafts", "notes"} {
		ids[name] = pickFolder(t, s, namedRepository(t, name))
	}
	for _, name := range []string{"Shop", "Billing"} {
		if _, err := s.Handle(t.Context(), "project.save", encodeRun(t, Project{Name: name, Folders: []string{ids["web"], ids["Orders"]}})); err != nil {
			t.Fatal(err)
		}
	}
	// "drafts" stays where the developer added it. "notes" was only looked at.
	for name, trusted := range map[string]bool{"Orders": true, "cache": true, "drafts": false} {
		if err := answerTrust(t, s, ids[name], trusted); err != nil {
			t.Fatal(err)
		}
	}
	var got []string
	for _, f := range knownFolders(t, s) {
		got = append(got, fmt.Sprint(f.Name, " ", f.Trusted != nil && *f.Trusted, " ", f.Projects))
	}
	if want := []string{"cache true []", "drafts false []", "Orders true [Shop Billing]", "web false [Shop Billing]"}; !slices.Equal(got, want) {
		t.Fatal(got)
	}
	// A folder without a project stays, so that the developer can trust it again.
	if err := answerTrust(t, s, ids["cache"], false); err != nil {
		t.Fatal(err)
	}
	if got := knownFolders(t, s); len(got) != 4 || got[0].Name != "cache" || *got[0].Trusted {
		t.Fatalf("%+v", got)
	}
}

func TestPrivateAndReplacedFoldersAreNotTrusted(t *testing.T) {
	s := runWorkspace(t)
	root, _ := setupRepository(t)
	id := pickFolder(t, s, root)
	links := realTemp(t)
	link := func(name, dir string) string {
		path := filepath.Join(links, name)
		if err := os.Symlink(dir, path); err != nil {
			t.Fatal(err)
		}
		return path
	}
	for _, dir := range []string{root, filepath.Dir(root), link("legacy", root)} {
		s.Legacy = dir
		if err := answerTrust(t, s, id, true); !errors.Is(err, denied) {
			t.Fatal("trusted a part of private data", dir, err)
		}
	}
	s.Legacy = ""
	home := os.Getenv("HOME")
	for _, dir := range []string{root, folderAt(t, root, "people", "me"), link("home", root)} {
		t.Setenv("HOME", dir)
		if err := answerTrust(t, s, id, true); !errors.Is(err, denied) {
			t.Fatal("trusted a whole home folder", dir, err)
		}
	}
	t.Setenv("HOME", home)
	// The checkout of GateRook has the data of its development builds inside.
	s.Legacy = folderAt(t, root, "desktop", ".dev", "home")
	if !slices.Contains(s.private(), filepath.Join(root, "desktop", ".dev")) {
		t.Fatal("the data of the other development builds is open", s.private())
	}
	if err := answerTrust(t, s, id, true); err != nil {
		t.Fatal(err)
	}
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.shareable(t.Context(), st.Roots[id]); err != nil {
		t.Fatal(err)
	}

	// Another repository in the same place is another folder.
	if err := os.RemoveAll(filepath.Join(root, ".git")); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), "/usr/bin/git", "init", "-q", "-b", "main")
	cmd.Dir = root
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	if err := s.shareable(t.Context(), st.Roots[id]); !errors.Is(err, stale) {
		t.Fatal("the new repository took over the trust", err)
	}
	if err := answerTrust(t, s, id, true); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	// The trust can still be ended.
	if err := answerTrust(t, s, id, false); err != nil {
		t.Fatal(err)
	}
}

func TestAFolderWithoutGitIsTrustedLikeAnyOther(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	home := realTemp(t)
	t.Setenv("HOME", home)
	notes, drafts := folderAt(t, home, "notes"), folderAt(t, home, "drafts")
	ids := map[string]string{}
	for _, dir := range []string{notes, drafts} {
		ids[dir] = pickFolder(t, s, dir)
		if err := answerTrust(t, s, ids[dir], true); err != nil {
			t.Fatal(err)
		}
	}
	check := func(dir string, want error, plain bool) {
		t.Helper()
		st, _, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		if err := s.shareable(t.Context(), st.Roots[ids[dir]]); err != want {
			t.Fatal(dir, err)
		}
		if got := knownFolders(t, s, ids[dir]); got[0].Plain != plain || !*got[0].Trusted {
			t.Fatalf("%+v", got)
		}
	}
	check(notes, nil, true)
	// With a repository in it, it is still the same folder.
	gitIn(t, notes, "init", "-b", "main")
	gitIn(t, notes, "commit", "--allow-empty", "-m", "Start")
	check(notes, nil, true)
	readBranches(t, s, ids[notes])
	check(notes, nil, false)

	// Another folder in the same place is not.
	if err := errors.Join(os.Rename(drafts, drafts+" before"), os.Mkdir(drafts, 0700)); err != nil {
		t.Fatal(err)
	}
	check(drafts, stale, true)
	if err := answerTrust(t, s, ids[drafts], true); !errors.Is(err, stale) {
		t.Fatal(err)
	}

	// What applications keep in the library stays with them.
	library := folderAt(t, home, "Library", "Example")
	t.Setenv("HOME", realTemp(t))
	id := pickFolder(t, s, library)
	t.Setenv("HOME", home)
	if err := answerTrust(t, s, id, true); !errors.Is(err, denied) {
		t.Fatal("trusted a folder of an application", err)
	}
}

func TestTrustWithoutAnInstalledGit(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	known, _ := setupRepository(t)
	added, _ := setupRepository(t)
	id := pickFolder(t, s, known)
	places := programs.Places
	programs.Places = func() []string { return nil }
	t.Cleanup(func() { programs.Places = places })
	// Nothing says without Git whether this is still the same repository.
	if err := answerTrust(t, s, id, true); err != programs.Missing("git") {
		t.Fatal(err)
	}
	v, err := s.Handle(t.Context(), "repository.pick", encodeRun(t, map[string]any{"path": added, "withoutGit": true}))
	if err != nil {
		t.Fatal(err)
	}
	if err := answerTrust(t, s, v.(picked).ID, true); err != nil {
		t.Fatal(err)
	}
}

func TestTrustedFoldersAreLimited(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	root, _ := setupRepository(t)
	id := pickFolder(t, s, root)
	change(t, s, func(st *state) {
		for i := range maxTrusted {
			st.Trusted[fmt.Sprint("folder", i)] = true
		}
	})
	if err := answerTrust(t, s, id, true); err == nil || err.Error() != "LIMIT" {
		t.Fatal(err)
	}
	if err := answerTrust(t, s, id, false); err != nil {
		t.Fatal(err)
	}
}

func TestATurnReachesTrustedFoldersOutsideItsRun(t *testing.T) {
	gittest.Full(t)
	s := twoApps(t, run{Binding: "codex account", Session: "opaque", summary: summary{ID: "run", Agent: "codex", Revision: 1, Status: "Running", Mode: "auto"}})
	own, other, declined, open := namedRepository(t, "web"), namedRepository(t, "web"), namedRepository(t, "notes"), namedRepository(t, "drafts")
	ids := map[string]string{}
	for _, root := range []string{own, other, declined, open} {
		ids[root] = pickFolder(t, s, root)
	}
	for root, trusted := range map[string]bool{own: true, other: true, declined: false} {
		if err := answerTrust(t, s, ids[root], trusted); err != nil {
			t.Fatal(err)
		}
	}
	change(t, s, func(st *state) {
		st.Runs[0].Checkouts = []checkout{{ID: ids[own], Name: "web"}}
		st.Runs[0].Grants = []grant{{Folder: ids[own], Root: own, Directory: own}}
	})
	job, stop := context.WithCancel(t.Context())
	defer stop()
	turn := &turn{cancel: stop}
	s.turns["run"] = turn
	list := s.useTrusted(job, storedRun(t, s), turn)
	got := list()
	parent := filepath.Base(filepath.Dir(other))
	if len(got) != 1 || got[0].ID != ids[other] || got[0].Name != parent+"/web" {
		t.Fatalf("%+v", got)
	}
	if place, err := got[0].Place(t.Context()); err != nil || place != other {
		t.Fatal(place, err)
	}

	// Every answer counts from the next call on.
	if err := answerTrust(t, s, ids[other], false); err != nil {
		t.Fatal(err)
	}
	if got := list(); len(got) != 0 {
		t.Fatalf("%+v", got)
	}
	if err := answerTrust(t, s, ids[open], true); err != nil {
		t.Fatal(err)
	}
	if got := list(); len(got) != 1 || got[0].ID != ids[open] || got[0].Name != "drafts" {
		t.Fatalf("%+v", got)
	}

	// Another account and an ended turn reach nothing.
	change(t, s, func(st *state) { st.Bindings["codex"] = "another account" })
	if got := list(); len(got) != 0 {
		t.Fatal("reached with another account")
	}
	change(t, s, func(st *state) { st.Bindings["codex"] = "codex account" })
	if len(list()) != 1 {
		t.Fatal("lost the folders")
	}
	turn.finishing = true
	if len(list()) != 0 {
		t.Fatal("reached after the turn")
	}
	turn.finishing = false
	stop()
	if len(list()) != 0 {
		t.Fatal("reached after a stop")
	}
}

// No permission of the run stands in for the developer outside its folders.
func TestAChangeOutsideTheRunIsAlwaysAsked(t *testing.T) {
	for _, mode := range []string{"manual", "auto", "bypass"} {
		s := twoApps(t, run{Binding: "codex account", Session: "opaque", Messages: []message{{Role: "You", Text: "Fix it"}},
			summary: summary{ID: "run", Agent: "codex", Revision: 1, Status: "Running", Mode: mode}})
		job := &turn{cancel: func() {}}
		s.turns["run"] = job
		edit := agents.Edit{Title: "orders / src/pay.ts", Before: "old", After: "new", Outside: true}
		s.jobs.Add(1)
		s.work(t.Context(), storedRun(t, s), job, "Fix it", func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
			if req.Trusted == nil {
				t.Error("no trusted folders")
			}
			for _, answer := range []string{"Deny", "Approve"} {
				reply := make(chan bool)
				go func() { reply <- req.Confirm(ctx, edit) }()
				q := answerNext(t, s, answer)
				if !strings.HasPrefix(q.Title, "Review file change outside this run: orders / src/pay.ts\nBefore\nold\nAfter\nnew") || !strings.HasPrefix(q.ID, "consent-") {
					t.Error(mode, q)
				}
				if <-reply != (answer == "Approve") {
					t.Error("did not follow the answer", mode, answer)
				}
			}
			ended, end := context.WithCancel(ctx)
			end()
			if req.Confirm(ended, edit) {
				t.Error("admitted the change of an ended call", mode)
			}
			emit(agents.Event{Kind: "step", Step: &agents.Step{Kind: "changed", Name: "orders/src/pay.ts", Root: -1}})
			return nil
		})
		r := storedRun(t, s)
		data, _ := json.Marshal(r.Messages)
		if !strings.Contains(string(data), `"Review file change outside this run: orders / src/pay.ts"`) || strings.Contains(string(data), "Before") || !strings.Contains(string(data), `{"kind":"changed","name":"orders/src/pay.ts"}`) {
			t.Fatal(mode, string(data))
		}
	}
}

// A command of git or gh can reach other people, so no permission of the run admits
// one that changes something.
func TestACommandOfGitIsAlwaysAsked(t *testing.T) {
	for _, mode := range []string{"manual", "auto", "bypass"} {
		s := twoApps(t, run{Binding: "codex account", Session: "opaque", Messages: []message{{Role: "You", Text: "Push it"}},
			summary: summary{ID: "run", Agent: "codex", Revision: 1, Status: "Running", Mode: mode, Checkouts: []checkout{{Name: "web"}}}})
		job := &turn{cancel: func() {}}
		s.turns["run"] = job
		s.jobs.Add(1)
		s.work(t.Context(), storedRun(t, s), job, "Push it", func(ctx context.Context, req agents.Request, _ func(agents.Event)) error {
			for _, tc := range []struct {
				edit agents.Edit
				want string
			}{
				{agents.Edit{Command: "git push origin HEAD"}, "Run this command in web?\ngit push origin HEAD"},
				{agents.Edit{Command: "git push", Title: "work/orders", Root: -1, Outside: true}, "Run this command outside this run, in work/orders?\ngit push"},
			} {
				for _, answer := range []string{"Deny", "Approve"} {
					reply := make(chan bool)
					go func() { reply <- req.Confirm(ctx, tc.edit) }()
					q := answerNext(t, s, answer)
					if q.Title != tc.want || !strings.HasPrefix(q.ID, "consent-") {
						t.Error(mode, q)
					}
					if <-reply != (answer == "Approve") {
						t.Error("did not follow the answer", mode, answer)
					}
				}
			}
			ended, end := context.WithCancel(ctx)
			end()
			if req.Confirm(ended, agents.Edit{Command: "git push"}) {
				t.Error("admitted the command of an ended call", mode)
			}
			return nil
		})
		r := storedRun(t, s)
		data, _ := json.Marshal(r.Messages)
		if !strings.Contains(string(data), `"Run this command in web?\n\n`+"```"+`\ngit push origin HEAD\n`+"```"+`"`) {
			t.Fatal(mode, string(data))
		}
	}
}

func TestAStepOutsideTheRunKeepsItsName(t *testing.T) {
	r := &run{summary: summary{Agent: "codex", Checkouts: []checkout{{Name: "web"}, {Name: "api"}}}}
	for _, tc := range []struct {
		step agents.Step
		want string
	}{
		{agents.Step{Kind: "read", Name: "orders/pay.ts", Root: -1}, "orders/pay.ts"},
		{agents.Step{Kind: "read", Name: "pay.ts", Root: 1}, "api/pay.ts"},
	} {
		if got := r.place(tc.step); got.Name != tc.want || got.Root != 0 {
			t.Error(got)
		}
	}
}
