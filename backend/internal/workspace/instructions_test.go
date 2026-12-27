package workspace

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
)

func guide(t *testing.T, s *Service, run, id, scope string) instructionView {
	t.Helper()
	v, err := s.Handle(t.Context(), "instructions.read", encodeRun(t, instructionRequest{ID: id, Run: run, Scope: scope}))
	if err != nil {
		t.Fatal(run, id, scope, err)
	}
	return v.(instructionView)
}

func saveGuide(t *testing.T, s *Service, run, id, scope, revision, text string) error {
	t.Helper()
	p := instructionRequest{ID: id, Run: run, Scope: scope, Revision: revision, Text: &text}
	_, err := s.Handle(t.Context(), "instructions.save", encodeRun(t, p))
	return err
}

func TestRepositoryInstructionsFollowTheCheckoutAndPersonalPreferencesFollowTheRepository(t *testing.T) {
	gittest.Full(t)
	w := startedRun(t)
	r := w.run()
	const shared, personal = "Test with make check.\n", "Prefer short answers."
	seen := guide(t, w.s, r.ID, "two", "shared")
	if seen.Branch != r.Checkouts[1].Branch || seen.File != "AGENTS.md" || seen.Text != "" {
		t.Fatal(seen)
	}
	if err := saveGuide(t, w.s, r.ID, "two", "shared", seen.Revision, shared); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{r.Directory, w.roots["two"]} {
		if _, err := os.Stat(filepath.Join(path, seen.File)); !os.IsNotExist(err) {
			t.Fatal("wrong checkout", path, err)
		}
	}
	before := guide(t, w.s, "", "two", "personal")
	if err := saveGuide(t, w.s, "", "two", "personal", before.Revision, personal); err != nil {
		t.Fatal(err)
	}
	if err := saveGuide(t, w.s, "", "two", "personal", before.Revision, "late"); err != stale {
		t.Fatal("old private revision", err)
	}
	if guide(t, w.s, r.ID, "two", "personal").Text != personal || guide(t, w.s, r.ID, "one", "personal").Text != "" {
		t.Fatal("personal instructions crossed repositories or were lost")
	}
	if raw, err := os.ReadFile(filepath.Join(r.Grants[1].Directory, seen.File)); err != nil || string(raw) != shared {
		t.Fatal("personal instructions reached the file or shared guidance changed", err)
	}
	change(t, w.s, func(st *state) {
		st.Connected[r.Agent], st.Bindings[r.Agent] = true, r.Binding
		st.Projects[0].Memory = "Keep the project rule"
	})
	var sent string
	_, err := w.s.direct(t.Context(), "run.send", encodeRun(t, command{ID: r.ID, Revision: r.Revision, Text: "Continue"}),
		oneModel(r.Binding), func(_ context.Context, req agents.Request, emit func(agents.Event)) error {
			sent = req.Prompt
			emit(agents.Event{Kind: "message", Text: "Done"})
			return nil
		})
	if err != nil {
		t.Fatal(err)
	}
	w.s.Wait()
	for _, part := range []string{"Keep the project rule", "workspace_write", `"root":1,"file":"AGENTS.md","shared":"Test with make check.\n","personal":"Prefer short answers."`} {
		if !strings.Contains(sent, part) {
			t.Errorf("missing %q in %q", part, sent)
		}
	}
	if strings.Contains(sent, w.roots["two"]) || strings.Contains(string(encodeRun(t, w.run().Messages)), personal) {
		t.Fatal("private data leaked")
	}
	current := guide(t, w.s, r.ID, "two", "personal")
	if err := saveGuide(t, w.s, r.ID, "two", "personal", current.Revision, ""); err != nil || strings.Contains(w.s.repositoryGuidance(r), personal) {
		t.Fatal("clearing a preference", err)
	}
}

func TestInstructionsRejectStaleUnknownAndRemovedTargets(t *testing.T) {
	gittest.Full(t)
	w := startedRun(t)
	r := w.run()
	seen := guide(t, w.s, r.ID, "two", "shared")
	for _, input := range []string{
		`{"id":"two","scope":"shared","path":"another.md"}`, `{"id":"two","scope":"other"}`,
		`{"id":"unknown","scope":"personal"}`, `{"id":"docs","run":"RUN","scope":"shared"}`,
		`{"id":"two","run":"absent","scope":"personal"}`,
	} {
		if _, err := w.s.Handle(t.Context(), "instructions.read", []byte(input)); err == nil {
			t.Errorf("accepted %s", input)
		}
	}
	for _, value := range []string{"password: hunter2", "invalid\x00text", strings.Repeat("a", maxShared+1)} {
		if err := saveGuide(t, w.s, r.ID, "two", "shared", seen.Revision, value); err == nil {
			t.Fatal("unsafe content accepted")
		}
	}
	for _, target := range [][3]string{{"", "two", "shared"}, {r.ID, "one", "shared"}, {r.ID, "two", "personal"}} {
		if err := saveGuide(t, w.s, target[0], target[1], target[2], seen.Revision, "wrong"); err != stale {
			t.Fatal(target, err)
		}
	}
	file := filepath.Join(r.Grants[1].Directory, seen.File)
	if err := os.WriteFile(file, []byte("New convention"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := saveGuide(t, w.s, r.ID, "two", "shared", seen.Revision, "late"); err != stale {
		t.Fatal(err)
	}
	if !strings.Contains(w.s.repositoryGuidance(r), "New convention") {
		t.Fatal("missed an external edit")
	}
	w.must(w.rows("one"))
	if err := saveGuide(t, w.s, r.ID, "two", "shared", seen.Revision, "removed"); err != denied || strings.Contains(w.s.repositoryGuidance(w.run()), "New convention") {
		t.Fatal("removed checkout still accessible", err)
	}
}

func TestFolderInstructionsRejectReplacementAndKeepSecretsOutOfContext(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	path := realTemp(t)
	id := addFolder(t, s, path).ID
	first := guide(t, s, "", id, "shared")
	file := filepath.Join(path, "CLAUDE.md")
	if err := os.WriteFile(file, []byte("First\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	claude := guide(t, s, "", id, "shared")
	if claude.File != "CLAUDE.md" || saveGuide(t, s, "", id, "shared", claude.Revision, "New\nline\n") != nil {
		t.Fatal("could not edit the existing Claude guide")
	}
	if raw, err := os.ReadFile(file); err != nil || string(raw) != "New\r\nline\r\n" {
		t.Fatal("lost line endings", err)
	}
	const secret = "password: hunter2"
	if err := os.WriteFile(file, []byte(secret), 0600); err != nil {
		t.Fatal(err)
	}
	if v, err := s.Handle(t.Context(), "instructions.read", encodeRun(t, instructionRequest{ID: id, Scope: "shared"})); err != secretEntry || v != nil {
		t.Fatal("secret in renderer", err)
	}
	r := &run{Grants: []grant{{Directory: path}}}
	if strings.Contains(s.repositoryGuidance(r), secret) || s.repositoryGuidance(&run{}) != "" {
		t.Fatal("unsafe prompt")
	}
	if err := os.Rename(path, filepath.Join(realTemp(t), "old")); err != nil {
		t.Fatal(err)
	}
	folderAt(t, path)
	if err := saveGuide(t, s, "", id, "shared", first.Revision, "wrong folder"); err != strayed {
		t.Fatal(err)
	}
}
