package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

func realTemp(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func folderAt(t *testing.T, parts ...string) string {
	t.Helper()
	dir := filepath.Join(parts...)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "/usr/bin/git", append([]string{"-c", "user.name=Test", "-c", "user.email=test@example.org"}, args...)...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatal(args, string(out), err)
	}
	return strings.TrimSpace(string(out))
}

func addFolder(t *testing.T, s *Service, path string) picked {
	t.Helper()
	added, err := s.Handle(t.Context(), "repository.pick", encodeRun(t, map[string]string{"path": path}))
	if err != nil {
		t.Fatal(path, err)
	}
	return added.(picked)
}

func readBranches(t *testing.T, s *Service, id string) branches {
	t.Helper()
	v, err := s.Handle(t.Context(), "repository.branches", encodeRun(t, map[string]string{"id": id}))
	if err != nil {
		t.Fatal(err)
	}
	return v.(branches)
}

func TestAnyFolderCanBeAdded(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	repository, _ := setupRepository(t)
	fresh := realTemp(t)
	gitIn(t, fresh, "init", "-b", "main")
	risky, _ := setupRepository(t)
	gitIn(t, risky, "config", "filter.example.clean", "touch started")
	ids := []string{}
	for path, reason := range map[string]string{
		realTemp(t):                        git.None,
		folderAt(t, repository, "sub dir"): git.Inside,
		fresh:                              git.Empty,
		risky:                              git.Settings,
		repository:                         "",
	} {
		added := addFolder(t, s, path)
		if added.Name != filepath.Base(path) || added.Plain != (reason != "") {
			t.Fatal(path, added)
		}
		if again := addFolder(t, s, path); again != added {
			t.Fatal("the same folder has two names", again, added)
		}
		found := readBranches(t, s, added.ID)
		if found.Plain != reason || (reason == "") != (len(found.Branches) == 1 && found.Head != "") {
			t.Fatal(path, found)
		}
		// The window reads lists, never null.
		if text := string(encodeRun(t, found)); strings.Contains(text, "null") || strings.Contains(text, path) {
			t.Fatal(text)
		}
		ids = append(ids, added.ID)
	}
	saved, err := s.Handle(t.Context(), "project.save", encodeRun(t, Project{Name: "Mixed", Folders: ids}))
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	plain := snapshot.(map[string]any)["plain"].(map[string]bool)
	if len(saved.(Project).Folders) != 5 || len(plain) != 4 {
		t.Fatal(saved, plain)
	}
	file := filepath.Join(repository, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{file, filepath.Join(repository, "missing"), "relative", "", "/"} {
		if _, err := s.Handle(t.Context(), "repository.pick", encodeRun(t, map[string]string{"path": path})); !errors.Is(err, denied) {
			t.Fatal(path, err)
		}
	}
}

// The private data of GateRook, of GRAI and of applications is never a place for
// an agent, whatever its path looks like.
func TestPrivateFoldersStayClosed(t *testing.T) {
	home := realTemp(t)
	t.Setenv("HOME", home)
	s := runWorkspace(t)
	s.Legacy = folderAt(t, realTemp(t), "legacy")
	library := folderAt(t, home, "Library")
	link := filepath.Join(home, "link")
	if err := os.Symlink(library, link); err != nil {
		t.Fatal(err)
	}
	pick := func(path string) error {
		_, err := s.Handle(t.Context(), "repository.pick", encodeRun(t, map[string]string{"path": path}))
		return err
	}
	for _, path := range []string{
		home, filepath.Dir(home), s.Root, filepath.Dir(s.Root), folderAt(t, s.Root, "checkouts"), s.Legacy, folderAt(t, s.Legacy, "vault"),
		folderAt(t, home, ".gaterook", "workspace"), folderAt(t, home, ".grai"), library, link, folderAt(t, library, "Application Support", "Browser"),
		folderAt(t, library, "LaunchAgents"), folderAt(t, home, ".ssh"), folderAt(t, home, "backup", ".aws"),
	} {
		if err := pick(path); !errors.Is(err, git.Guarded) {
			t.Fatal(path, err)
		}
	}
	// A disk that ignores the case of names has one folder under both paths.
	upper := filepath.Join(home, "LIBRARY")
	if _, err := os.Stat(upper); err == nil {
		if err := pick(upper); err == nil {
			t.Fatal("another spelling opened a private folder")
		}
	}
	for _, path := range []string{
		folderAt(t, home, "Documents", "notes"), folderAt(t, library, "Mobile Documents", "com~apple~CloudDocs", "notes"), folderAt(t, library, "CloudStorage", "Drive", "notes"),
	} {
		if err := pick(path); err != nil {
			t.Fatal(path, err)
		}
	}
	// A repository there was put there to be worked on, as before, but not in the
	// folder itself.
	for _, repository := range []string{folderAt(t, home, ".gaterook", "worktrees", "work"), home} {
		gitIn(t, repository, "init", "-b", "main")
		gitIn(t, repository, "commit", "--allow-empty", "-m", "base")
		id := addFolder(t, s, repository).ID
		found := readBranches(t, s, id)
		change(t, s, func(st *state) {
			st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{id}}}
		})
		st, _, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		start := command{Project: "project", ProjectRevision: 1, DirectConfirmed: true, Checkouts: []selection{{ID: id, Base: "main", Head: found.Head, Direct: true}}}
		r := &run{summary: summary{ID: "direct" + filepath.Base(repository)}}
		if err := s.prepare(t.Context(), st, r, start); repository == home && !errors.Is(err, denied) {
			t.Fatal(repository, err)
		}
	}
}

func TestAFolderBecomesARepository(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	path := realTemp(t)
	added := addFolder(t, s, path)
	saved, err := s.Handle(t.Context(), "project.save", encodeRun(t, Project{Name: "Example", Folders: []string{added.ID}}))
	if err != nil {
		t.Fatal(err)
	}
	enable := encodeRun(t, map[string]any{"id": added.ID, "enabled": true})
	if _, err := s.Handle(t.Context(), "repository.index", enable); err == nil {
		t.Fatal("indexed a folder without commits")
	}
	if found, err := s.Handle(t.Context(), "repository.origins", encodeRun(t, map[string]any{"ids": []string{added.ID}})); err != nil || len(found.(map[string]string)) != 0 {
		t.Fatal(found, err)
	}
	gitIn(t, path, "init", "-b", "main")
	gitIn(t, path, "commit", "--allow-empty", "-m", "base")
	gitIn(t, path, "remote", "add", "origin", "https://github.com/example/app.git")
	if found := readBranches(t, s, added.ID); found.Plain != "" || found.Branch != "main" {
		t.Fatal(found)
	}
	again := addFolder(t, s, path)
	if again.ID != added.ID || again.Plain {
		t.Fatal(again, added)
	}
	snapshot, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil || len(snapshot.(map[string]any)["plain"].(map[string]bool)) != 0 {
		t.Fatal(snapshot, err)
	}
	if _, err := s.Handle(t.Context(), "repository.index", enable); err != nil {
		t.Fatal(err)
	}
	if found, err := s.Handle(t.Context(), "repository.origins", encodeRun(t, map[string]any{"ids": saved.(Project).Folders})); err != nil || found.(map[string]string)[added.ID] != "example/app" {
		t.Fatal(found, err)
	}
	// Another folder at the same path is not what the person gave.
	if err := os.Rename(path, path+"-moved"); err != nil {
		t.Fatal(err)
	}
	folderAt(t, path)
	if _, err := s.Handle(t.Context(), "repository.branches", encodeRun(t, map[string]string{"id": added.ID})); !errors.Is(err, denied) {
		t.Fatal(err)
	}
	if other := addFolder(t, s, path); other.ID == added.ID {
		t.Fatal("a new folder took over an earlier permission")
	}
}

func TestAFolderWithoutAnInstalledGit(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	repository, _ := setupRepository(t)
	other := addFolder(t, s, func() string { path, _ := setupRepository(t); return path }())
	places, own := programs.Places, programs.Dir
	restore := func() { programs.Places, programs.Dir = places, own }
	t.Cleanup(restore)
	programs.Places, programs.Dir = func() []string { return nil }, ""
	missing := programs.Missing("git")
	pick := func(input map[string]any) (picked, error) {
		v, err := s.Handle(t.Context(), "repository.pick", encodeRun(t, input))
		if err != nil {
			return picked{}, err
		}
		return v.(picked), nil
	}
	if _, err := pick(map[string]any{"path": repository}); err != missing {
		t.Fatal(err)
	}
	if v, err := pick(map[string]any{"path": realTemp(t)}); err != nil || !v.Plain {
		t.Fatal("a plain folder needs no Git", v, err)
	}
	added, err := pick(map[string]any{"path": repository, "withoutGit": true})
	if err != nil || !added.Plain {
		t.Fatal(added, err)
	}
	if found := readBranches(t, s, added.ID); found.Plain != withoutGit {
		t.Fatal(found)
	}
	// A folder that was added as a repository is no plain one now.
	if _, err := s.Handle(t.Context(), "repository.branches", encodeRun(t, map[string]string{"id": other.ID})); err != missing {
		t.Fatal(err)
	}
	restore()
	if found := readBranches(t, s, added.ID); found.Plain != "" || found.Branch != "main" {
		t.Fatal(found)
	}
	if again, err := pick(map[string]any{"path": repository}); err != nil || again.ID != added.ID || again.Plain {
		t.Fatal(again, err)
	}
}

func TestARunInAPlainFolder(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	ctx := t.Context()
	path := realTemp(t)
	repository, head := setupRepository(t)
	plain, tracked := addFolder(t, s, path), addFolder(t, s, repository)
	change(t, s, func(st *state) {
		st.Projects = []Project{{ID: "project", Name: "Example", Revision: 1, Folders: []string{plain.ID, tracked.ID}}}
	})
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	name := "safe123"
	start := func(confirmed bool, list ...selection) (*run, error) {
		r := &run{summary: summary{ID: name, Project: "project", Revision: 1, Status: "In review"}}
		return r, s.prepare(ctx, st, r, command{Project: "project", ProjectRevision: 1, DirectConfirmed: confirmed, Checkouts: list})
	}
	here, there := selection{ID: plain.ID, Direct: true}, selection{ID: tracked.ID, Base: "main", Head: head}
	for title, test := range map[string]struct {
		confirmed bool
		list      []selection
		want      error
	}{
		"nobody confirmed it":        {false, []selection{here}, denied},
		"as if it had branches":      {true, []selection{{ID: plain.ID}}, denied},
		"with a branch":              {true, []selection{{ID: plain.ID, Direct: true, Base: "main", Head: head}}, stale},
		"with a commit":              {true, []selection{{ID: plain.ID, Direct: true, Head: head}}, stale},
		"a repository without one":   {true, []selection{here, {ID: tracked.ID, Direct: true}}, stale},
		"twice":                      {true, []selection{here, here}, denied},
		"after a change of the kind": {true, []selection{here, {ID: tracked.ID, Base: "main"}}, stale},
	} {
		if _, err := start(test.confirmed, test.list...); !errors.Is(err, test.want) {
			t.Fatal(title, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(s.Root, "checkouts")); !os.IsNotExist(err) {
		t.Fatal("a refused start left a worktree", err)
	}
	r, err := start(true, here, there)
	if err != nil {
		t.Fatal(err)
	}
	if dirs := r.directories(); dirs[0] != path || dirs[1] == repository || r.Checkouts[0].Branch != "" || !r.Checkouts[0].Direct || r.Checkouts[1].Branch != "update/safe123" {
		t.Fatal(dirs, r.Checkouts)
	}
	if text := st.surroundings(r); !strings.Contains(text, "0 = "+string(encodeRun(t, plain.Name))+", a folder without Git.") || strings.Count(text, "without Git") != 1 {
		t.Fatal(text)
	}
	r.Messages = []message{{Role: "You", Text: "Tidy up"}}
	st.Runs = append(st.Runs, *r)
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	review := func(folder string) map[string]any {
		t.Helper()
		v, err := s.review(ctx, "review.diff", encodeRun(t, map[string]any{"id": r.ID, "folder": folder}))
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)
	}
	// The agent changes a file. The review cannot show it and does not claim to.
	if err := os.WriteFile(filepath.Join(path, "notes"), []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	shown := review("")
	if rows := shown["checkouts"].([]reviewed); shown["folder"] != plain.ID || rows[0].Changed || rows[0].Dirty || rows[0].Base != "" || shown["diff"].(git.Diff).Patch != "" || len(rows) != 2 {
		t.Fatal(shown)
	}
	digest := shown["diff"].(git.Diff).Digest
	if _, err := s.review(ctx, "review.commit", encodeRun(t, map[string]any{"id": r.ID, "folder": plain.ID, "digest": digest, "title": "Work"})); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	if _, err := s.pull(ctx, "pull.preview", encodeRun(t, map[string]any{"id": r.ID, "folder": plain.ID, "digest": digest, "title": "Work", "body": "", "draft": false})); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	// A test counts until the next turn that can change something.
	passTest(t, s, r.ID)
	for _, said := range []message{{Role: "You", Text: "Test these changes on Dev.", Aside: true}, {Role: "You", Text: "Go on"}} {
		change(t, s, func(st *state) {
			entry := st.find(r.ID)
			entry.Messages = append(entry.Messages, said)
		})
		if v := review("")["tested"].([]string); slices.Contains(v, onDev) != said.Aside {
			t.Fatal(said.Text, v)
		}
	}
	if got := s.outcome(ctx, r.ID); got != "In review" {
		t.Fatal(got)
	}
	// Two runs never write in one folder at the same time.
	s.turns[r.ID] = &turn{}
	name = "another"
	if _, err := start(true, here); !errors.Is(err, busy) {
		t.Fatal(err)
	}
	delete(s.turns, r.ID)

	resume := func() error {
		t.Helper()
		if err := s.Recover(); err != nil {
			t.Fatal(err)
		}
		st, _, err := s.read()
		if err != nil {
			t.Fatal(err)
		}
		return s.resume(ctx, st, st.find(r.ID))
	}
	if err := resume(); err != nil {
		t.Fatal("after a restart", err)
	}
	// The run goes on as it began after the folder has become a repository.
	gitIn(t, path, "init", "-b", "main")
	gitIn(t, path, "commit", "--allow-empty", "-m", "base")
	readBranches(t, s, plain.ID)
	if err := resume(); err != nil {
		t.Fatal("after it became a repository", err)
	}
	if v := review(plain.ID); v["checkouts"].([]reviewed)[0].Base != "" {
		t.Fatal(v)
	}
	// Another folder at this path is not the one that the agent was let into.
	if err := os.Rename(path, path+"-moved"); err != nil {
		t.Fatal(err)
	}
	folderAt(t, path)
	if err := resume(); !errors.Is(err, strayed) {
		t.Fatal(err)
	}
	if _, err := s.review(ctx, "review.diff", encodeRun(t, map[string]any{"id": r.ID, "folder": plain.ID})); !errors.Is(err, stale) {
		t.Fatal(err)
	}
	change(t, s, func(st *state) { delete(st.Roots, plain.ID) })
	if err := resume(); !errors.Is(err, denied) {
		t.Fatal("the person took the folder back", err)
	}
}

func TestAStoredFolderOfAnEarlierVersion(t *testing.T) {
	var f folder
	if err := json.Unmarshal([]byte(`{"Path":"/work/app","Name":"app","Identity":"known"}`), &f); err != nil || f != (folder{Path: "/work/app", Name: "app", Identity: "known"}) {
		t.Fatal(f, err)
	}
	old := &run{summary: summary{Checkouts: []checkout{{ID: "one", Base: "main", Branch: "main", Direct: true}}}}
	if old.Checkouts[0].plain() {
		t.Fatal("an earlier direct run turned into one without branches")
	}
}

// From a folder without a package, npm works in the nearest one above that has some. A development
// build has its data in the source checkout, so an agent would install into the checkout itself.
func TestNpmStaysWithTheCheckoutsOfRuns(t *testing.T) {
	for around, want := range map[string]bool{"README.md": false, "package.json": true, "node_modules": true} {
		project := realTemp(t)
		if err := os.WriteFile(filepath.Join(project, around), nil, 0600); err != nil {
			t.Fatal(err)
		}
		s := runWorkspace(t)
		s.Root = folderAt(t, project, "desktop", ".dev", "workspace-dev", "workspace", "v1")
		if err := s.Recover(); err != nil {
			t.Fatal(err)
		}
		if text, err := os.ReadFile(agents.Fence(filepath.Join(s.Root, "checkouts"))); (string(text) == "{}\n") != want {
			t.Fatal("with", around, "around the data:", string(text), err)
		}
	}
}
