package workspace

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/store"
)

func bindAccount(t *testing.T, s *Service, app, binding string) {
	t.Helper()
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Connected[app] = binding != ""
	st.Bindings[app] = binding
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
}

func snapshotEfforts(t *testing.T, s *Service) map[string]string {
	t.Helper()
	snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	wire := encodeRun(t, snap)
	if bytes.Contains(wire, []byte("private-binding")) {
		t.Fatal("snapshot exposed an account binding")
	}
	var result struct{ SavedEfforts map[string]string }
	if err := json.Unmarshal(wire, &result); err != nil {
		t.Fatal(err)
	}
	return result.SavedEfforts
}

func TestSavedEffortFollowsTheConnectedAccount(t *testing.T) {
	s := runWorkspace(t)
	save := func(app, effort string) error {
		_, err := s.Handle(t.Context(), "agent.effort", encodeRun(t, map[string]string{"id": app, "effort": effort}))
		return err
	}
	saved := func(want map[string]string) {
		t.Helper()
		if got := snapshotEfforts(t, s); !maps.Equal(got, want) {
			t.Fatal("unexpected saved levels", got)
		}
	}
	if save("codex", "high") == nil {
		t.Fatal("saved a level without a connected account")
	}
	bindAccount(t, s, "codex", "private-binding-work")
	bindAccount(t, s, "cursor", "private-binding-cursor")
	for _, step := range [][2]string{{"codex", "low"}, {"cursor", "xhigh"}, {"codex", "high"}} {
		if err := save(step[0], step[1]); err != nil {
			t.Fatal(step, err)
		}
	}
	saved(map[string]string{"codex": "high", "cursor": "xhigh"})

	// Another account starts without a level. It returns with its own account.
	bindAccount(t, s, "codex", "private-binding-personal")
	saved(map[string]string{"cursor": "xhigh"})
	if err := save("codex", "max"); err != nil {
		t.Fatal(err)
	}
	bindAccount(t, s, "codex", "private-binding-work")
	saved(map[string]string{"codex": "high", "cursor": "xhigh"})
	if err := save("codex", ""); err != nil {
		t.Fatal(err)
	}
	saved(map[string]string{"cursor": "xhigh"})
	bindAccount(t, s, "codex", "private-binding-personal")
	saved(map[string]string{"codex": "max", "cursor": "xhigh"})
	bindAccount(t, s, "codex", "")
	saved(map[string]string{"cursor": "xhigh"})
	if save("codex", "low") == nil {
		t.Fatal("saved a level for a disconnected app")
	}
}

// A workspace of an earlier version has a level for every model, newest first.
func TestTheLastLevelOfAnyModelBecomesTheOneOfTheAccount(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding")
	bindAccount(t, s, "cursor", "private-binding-cursor")
	type earlier struct{ Binding, Model, Effort string }
	if err := s.DB.Put(effortsKey, 0, []earlier{
		{"private-binding-cursor", "grok-4.7[context=256k]", "retired"},
		{"private-binding", "gpt-6", "high"},
		{"private-binding-cursor", "auto", "low"},
		{"private-binding", "gpt-5", "low"},
	}); err != nil {
		t.Fatal(err)
	}
	if got := snapshotEfforts(t, s); !maps.Equal(got, map[string]string{"codex": "high"}) {
		t.Fatal("unexpected saved levels", got)
	}
	if _, err := s.Handle(t.Context(), "agent.effort", []byte(`{"id":"codex","effort":""}`)); err != nil {
		t.Fatal(err)
	}
	if got := snapshotEfforts(t, s); len(got) != 0 {
		t.Fatal("a level of another model came back", got)
	}
}

func TestSavedEffortRefusesUnknownInput(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding")
	for _, input := range []string{
		`{"id":"codex","effort":"extreme"}`,
		`{"id":"unknown","effort":"high"}`,
		`{"id":"codex","model":"gpt-6","effort":"high"}`,
		`{"id":"codex","effort":"high","binding":"other"}`,
		`{}`,
	} {
		if _, err := s.Handle(t.Context(), "agent.effort", []byte(input)); err == nil {
			t.Error("accepted", input)
		}
	}
	if got := snapshotEfforts(t, s); len(got) != 0 {
		t.Fatal("refused input was saved", got)
	}
}

func TestSavedEffortsAreBoundedAndEncryptedAcrossRestart(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding")
	full := make([]savedEffort, maxEfforts)
	for i := range full {
		full[i] = savedEffort{fmt.Sprintf("private-binding-%d", i), "low"}
	}
	if err := s.DB.Put(effortsKey, 0, full); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Handle(t.Context(), "agent.effort", []byte(`{"id":"codex","effort":"high"}`)); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(filepath.Join(s.Root, "workspace.db"))
	if err != nil || bytes.Contains(file, []byte("private-binding")) {
		t.Fatal("plaintext preference on disk", err)
	}
	db, err := store.Open(s.Root, "test", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cold := &Service{Root: s.Root, DB: db, Ctx: t.Context()}
	if err := cold.Recover(); err != nil {
		t.Fatal(err)
	}
	if got := snapshotEfforts(t, cold); !maps.Equal(got, map[string]string{"codex": "high"}) {
		t.Fatal("unexpected saved levels after restart", got)
	}
	var list []savedEffort
	if _, err := db.Get(effortsKey, &list); err != nil || len(list) != maxEfforts || list[maxEfforts-1].Binding != "private-binding-498" {
		t.Fatal("unexpected bound", len(list), err)
	}
}

func TestDamagedEffortsLeaveTheWorkspaceUsable(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding")
	if err := s.DB.Put(effortsKey, 0, "damaged"); err != nil {
		t.Fatal(err)
	}
	if got := snapshotEfforts(t, s); len(got) != 0 {
		t.Fatal("damaged preference reached the renderer", got)
	}
}
