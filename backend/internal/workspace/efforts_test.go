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

func snapshotEfforts(t *testing.T, s *Service) map[string]map[string]string {
	t.Helper()
	snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	wire := encodeRun(t, snap)
	if bytes.Contains(wire, []byte("private-binding")) {
		t.Fatal("snapshot exposed an account binding")
	}
	var result struct{ SavedEfforts map[string]map[string]string }
	if err := json.Unmarshal(wire, &result); err != nil {
		t.Fatal(err)
	}
	return result.SavedEfforts
}

func TestSavedEffortFollowsTheConnectedAccount(t *testing.T) {
	s := runWorkspace(t)
	save := func(app, model, effort string) error {
		_, err := s.Handle(t.Context(), "agent.effort", encodeRun(t, map[string]string{"id": app, "model": model, "effort": effort}))
		return err
	}
	if save("codex", "gpt-6", "high") == nil {
		t.Fatal("saved a level without a connected account")
	}
	bindAccount(t, s, "codex", "private-binding-work")
	bindAccount(t, s, "cursor", "private-binding-cursor")
	for _, step := range [][3]string{
		{"codex", "gpt-6", "low"},
		{"codex", "gpt-6", "high"},
		{"codex", "", "medium"},
		{"cursor", "grok-4.7[context=256k]", "xhigh"},
	} {
		if err := save(step[0], step[1], step[2]); err != nil {
			t.Fatal(step, err)
		}
	}
	work := map[string]string{"gpt-6": "high", "": "medium"}
	got := snapshotEfforts(t, s)
	if !maps.Equal(got["codex"], work) || !maps.Equal(got["cursor"], map[string]string{"grok-4.7[context=256k]": "xhigh"}) {
		t.Fatal("unexpected saved levels", got)
	}

	// Another account starts without them. They return with their own account.
	bindAccount(t, s, "codex", "private-binding-personal")
	if got := snapshotEfforts(t, s); len(got["codex"]) != 0 {
		t.Fatal("one account's levels reached another", got)
	}
	if err := save("codex", "gpt-6", "max"); err != nil {
		t.Fatal(err)
	}
	bindAccount(t, s, "codex", "private-binding-work")
	if got := snapshotEfforts(t, s); !maps.Equal(got["codex"], work) {
		t.Fatal("the account lost its levels", got)
	}
	if err := save("codex", "gpt-6", ""); err != nil {
		t.Fatal(err)
	}
	if got := snapshotEfforts(t, s); !maps.Equal(got["codex"], map[string]string{"": "medium"}) {
		t.Fatal("Default did not clear the saved level", got)
	}
	bindAccount(t, s, "codex", "")
	if got := snapshotEfforts(t, s); got["codex"] != nil || save("codex", "gpt-6", "low") == nil {
		t.Fatal("a disconnected app kept its levels", got)
	}
}

func TestSavedEffortRefusesUnknownInput(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding")
	bindAccount(t, s, "cursor", "private-binding")
	for _, input := range []string{
		`{"id":"codex","model":"gpt-6","effort":"extreme"}`,
		`{"id":"codex","model":"../gpt","effort":"high"}`,
		`{"id":"codex","model":"grok-4.7[context=256k]","effort":"high"}`,
		`{"id":"cursor","model":"grok-4.7[shell=true]","effort":"high"}`,
		`{"id":"cursor","model":"grok-4.7[context=256k","effort":"high"}`,
		`{"id":"unknown","model":"gpt-6","effort":"high"}`,
		`{"id":"codex","model":"gpt-6","effort":"high","binding":"other"}`,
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
	for i := range maxEfforts + 1 {
		input := fmt.Sprintf(`{"id":"codex","model":"model-%d","effort":"high"}`, i)
		if _, err := s.Handle(t.Context(), "agent.effort", []byte(input)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(filepath.Join(s.Root, "workspace.db"))
	if err != nil || bytes.Contains(file, []byte("private-binding")) || bytes.Contains(file, []byte("model-500")) {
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
	got := snapshotEfforts(t, cold)["codex"]
	if len(got) != maxEfforts || got["model-0"] != "" || got["model-1"] != "high" || got["model-500"] != "high" {
		t.Fatal("unexpected saved levels after restart", len(got))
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
