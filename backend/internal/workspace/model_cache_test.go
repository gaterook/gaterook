package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/store"
)

func catalogApp() agents.App {
	app := agents.App{ID: "cursor", Binding: "cli:opaque-private-binding", Name: "Cursor", Account: "dev@example.org", Desktop: true, Installed: true, Ready: true, Local: true}
	const model = "grok-4.7[fast=true]"
	app.ModelsCheckedAt = time.Now().Add(-56 * time.Minute).UnixMilli()
	app.Models = []string{model}
	app.ModelLabels = map[string]string{model: "Catalog display label"}
	app.ModelEfforts = map[string][]string{model: {"low", "high"}}
	app.Efforts = []string{"medium"}
	return app
}

func previewModels(t *testing.T, s *Service) []agents.App {
	t.Helper()
	snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte(`{"includeModels":true}`))
	if err != nil {
		t.Fatal(err)
	}
	wire := encodeRun(t, snap)
	var part struct{ CachedModels json.RawMessage }
	if err := json.Unmarshal(wire, &part); err != nil {
		t.Fatal(err)
	}
	// The list of accounts names the connected one. The cache never does.
	for _, marker := range []string{"opaque-private-binding", "private-runner", "alternate-account"} {
		if bytes.Contains(wire, []byte(marker)) {
			t.Fatal("cache exposed account or profile metadata")
		}
	}
	if bytes.Contains(part.CachedModels, []byte("dev@example.org")) {
		t.Fatal("cache exposed the account")
	}
	var choices []agents.App
	if part.CachedModels != nil && json.Unmarshal(part.CachedModels, &choices) != nil {
		t.Fatal("damaged cache")
	}
	return choices
}

func TestModelCatalogSurvivesWorkspaceRestart(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	app := catalogApp()
	app.Models = nil
	if _, err := s.applyDiscovery(ctx, []agents.App{app}, true, nil); err != nil {
		t.Fatal(err)
	}
	app = catalogApp()
	app.Runner = "private-runner"
	app.Alternate = &agents.App{ID: "cursor", Account: "alternate-account"}
	if _, err := s.agentModels(ctx, app.ID, func(context.Context, string, string, ...string) agents.App { return app }); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(filepath.Join(s.Root, "workspace.db"))
	if err != nil || bytes.Contains(file, []byte(app.Models[0])) || bytes.Contains(file, []byte("Catalog display label")) || bytes.Contains(file, []byte(app.Binding)) {
		t.Fatal("plaintext model cache on disk", err)
	}
	db, err := store.Open(s.Root, "test", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cold := &Service{Root: s.Root, DB: db, Ctx: ctx}
	if err := cold.Recover(); err != nil {
		t.Fatal(err)
	}
	choices := previewModels(t, cold)
	if len(choices) != 1 {
		t.Fatal("missing startup catalog")
	}
	got := choices[0]
	if got.Name != "Cursor" || got.ID != app.ID || got.Ready || got.Installed || got.Connected || got.CanSignIn || got.Local ||
		got.Account != "" || got.ModelsCheckedAt != app.ModelsCheckedAt || !slices.Equal(got.Models, app.Models) ||
		got.ModelLabels[app.Models[0]] != "Catalog display label" || !slices.Equal(got.ModelEfforts[app.Models[0]], []string{"low", "high"}) ||
		!slices.Equal(got.Efforts, app.Efforts) {
		t.Fatal("did not restore only the original picker settings")
	}
	if snap, err := cold.Handle(ctx, "workspace.snapshot", []byte("{}")); err != nil || bytes.Contains(encodeRun(t, snap), []byte("cachedModels")) {
		t.Fatal("sent catalogs on routine workspace polls")
	}
	verified := agents.App{ID: app.ID, Binding: app.Binding, Ready: true}
	if !cold.modelSnapshot()[app.ID].AttachACP(&verified) || verified.ModelsCheckedAt != app.ModelsCheckedAt || !slices.Equal(verified.Models, app.Models) {
		t.Fatal("the verified account cannot use the restored catalog")
	}
	if _, err := cold.Handle(ctx, "agent.disconnect", []byte(`{"id":"cursor"}`)); err != nil {
		t.Fatal(err)
	}
	var saved map[string]agents.CachedModels
	if _, err := db.Get(modelCacheKey, &saved); err != nil || len(saved) > 0 || len(previewModels(t, cold)) > 0 {
		t.Fatal("disconnect did not clear cached options")
	}
}

func TestModelCatalogRecoveryRejectsStaleAndInvalidChoices(t *testing.T) {
	for _, tc := range []string{"expired", "future", "changed profile", "disconnected", "unsafe ID", "invalid effort", "foreign label", "bad record"} {
		t.Run(tc, func(t *testing.T) {
			s := runWorkspace(t)
			app := catalogApp()
			st, rev, err := s.read()
			if err != nil {
				t.Fatal(err)
			}
			st.Connected[app.ID] = tc != "disconnected"
			st.Bindings[app.ID] = app.Binding
			if err := s.DB.Put("state", rev, st); err != nil {
				t.Fatal(err)
			}
			switch tc {
			case "expired":
				app.ModelsCheckedAt = time.Now().Add(-time.Hour).UnixMilli()
			case "future":
				app.ModelsCheckedAt = time.Now().Add(time.Hour).UnixMilli()
			case "changed profile":
				app.Binding = "extra:opaque-private-binding"
			case "unsafe ID":
				app.Models = []string{"fake[mode=yolo]"}
			case "invalid effort":
				app.ModelEfforts[app.Models[0]] = []string{"arbitrary"}
			case "foreign label":
				app.ModelLabels["missing"] = "Unlisted"
			}
			var value any = map[string]agents.CachedModels{app.ID: app.CachedModels()}
			if tc == "bad record" {
				value = "incompatible"
			}
			if err := s.DB.Put(modelCacheKey, 0, value); err != nil {
				t.Fatal(err)
			}
			if err := s.Recover(); err != nil || len(previewModels(t, s)) != 0 || len(s.modelSnapshot()) != 0 {
				t.Fatal("reused invalid cache or blocked startup", err)
			}
		})
	}
}

func TestModelCatalogDiscoveryAndSnapshotBudget(t *testing.T) {
	s := runWorkspace(t)
	app := catalogApp()
	app.ID = "codex"
	app.ModelEfforts = nil
	app.ModelLabels = nil
	app.Models = []string{"one"}
	if _, err := s.applyDiscovery(t.Context(), []agents.App{app}, true, nil); err != nil {
		t.Fatal(err)
	}
	if len(previewModels(t, s)) != 1 {
		t.Fatal("discovery did not persist the catalog")
	}
	rev := s.models.revision
	if _, err := s.applyDiscovery(t.Context(), []agents.App{app}, true, nil); err != nil || s.models.revision != rev {
		t.Fatal("reused model list was written again")
	}
	st, _, _ := s.read()
	snap := map[string]any{"draft": string(bytes.Repeat([]byte("x"), ipc.MaxReplyBytes-300))}
	s.addModelPreviews(snap, st)
	if snap["cachedModels"] != nil {
		t.Fatal("optional previews crowded out the workspace")
	}
}

func TestDiscoveryRevokesOnlyTheAccountBeingChecked(t *testing.T) {
	s := runWorkspace(t)
	app := catalogApp()
	if _, err := s.applyDiscovery(t.Context(), []agents.App{app}, true, nil); err != nil {
		t.Fatal(err)
	}
	other := app
	other.Binding = "extra:another-profile"
	for _, binding := range []string{other.Binding, app.Binding} {
		row, err := s.applyDiscovery(t.Context(), []agents.App{other}, false, map[string]string{app.ID: binding})
		if err != nil || !row[0].Reconnect {
			t.Fatal("did not detect a profile change")
		}
		if (len(previewModels(t, s)) > 0) != (binding != app.Binding) {
			t.Fatal("stale discovery changed the wrong cache")
		}
	}
	if err := s.Recover(); err != nil || len(previewModels(t, s)) > 0 {
		t.Fatal("revoked choices survived restart")
	}
}
