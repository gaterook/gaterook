package agents

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

const cursorOptions = `[
	{"id":"context","category":"model_config","currentValue":"256k","options":[{"value":"256k"}]},
	{"id":"thinking","category":"thought_level","currentValue":"true","options":[{"value":"true"},{"value":"false"}]},
	{"id":"reasoning_effort","category":"thought_level","currentValue":"high","options":[{"options":[{"value":"low"},{"value":"high"},{"value":"other"}]}]},
	{"id":"fast","category":"model_config","currentValue":"false","options":[{"value":"false"},{"value":"true"}]},
	{"id":"mode","category":"model_config","currentValue":"yolo","options":[{"value":"yolo"}]}
]`

const cursorListing = `{"models":[
	{"value":"default","name":"Auto"},
	{"value":"grok-4.7","name":"Grok 4.7","configOptions":` + cursorOptions + `},
	{"value":"model-1","name":"Unsafe\nlabel","configOptions":[{"id":"fast","currentValue":"false","options":[{"value":"false"}]}]},
	{"value":"--model"},{"value":"bad[mode=yolo]"},{"value":"default"}
]}`

const (
	standard = "grok-4.7[context=256k,thinking=true,reasoning_effort=high,fast=false]"
	fast     = "grok-4.7[context=256k,thinking=true,reasoning_effort=high,fast=true]"
)

func acpReply(id int, result string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":%s}`, id, strings.Join(strings.Fields(result), " "))
}

func TestCursorCatalogBeforeFirstPrompt(t *testing.T) {
	s, sent := acpTranscript("cursor", `{"jsonrpc":"2.0","id":1,"error":{"code":-32000}}`, acpReply(2, "{}"), acpReply(3, cursorListing))
	app := App{ID: "cursor", Ready: true, Binding: t.Name()}
	defer acpOptions.Delete(app.Binding)
	s.req.current = func() bool { return true }
	s.refreshModels(t.Context(), "/isolated", &app)
	if !app.Ready || !slices.Equal(app.Models, []string{"default[]", standard, fast, "model-1[fast=false]"}) ||
		app.ModelLabels[fast] != "Grok 4.7" || app.ModelLabels["model-1[fast=false]"] != "" ||
		!slices.Equal(app.ModelEfforts[standard], []string{"low", "high"}) || !slices.Equal(app.ModelEfforts[fast], app.ModelEfforts[standard]) {
		t.Fatal("unexpected catalog", app)
	}
	wire := sent.String()
	if strings.Count(wire, "cursor/list_available_models") != 2 || strings.Count(wire, "authenticate") != 1 || strings.Contains(wire, "session/") || strings.Contains(wire, "mcpServers") {
		t.Fatal("unexpected discovery side effect", wire)
	}
	if cached, ok := acpOptions.Load(app.Binding); !ok || !slices.Contains(cached.(modelCatalog).Models, fast) {
		t.Fatal("run validation did not receive the account's options")
	}
}

func TestCursorDiscoveryRequiresCurrentIdentity(t *testing.T) {
	for _, response := range []string{
		`{"jsonrpc":"2.0","id":1,"error":{"code":-32000}}`,
		`{"jsonrpc":"2.0","method":"auth/logout"}`,
		acpReply(1, cursorListing),
	} {
		s, sent := acpTranscript("cursor", response)
		s.req.current = func() bool { return false }
		app := App{ID: "cursor", Binding: t.Name(), Ready: true}
		app.addModel("saved[]", "Saved")
		acpOptions.Store(app.Binding, app.modelCatalog)
		s.refreshModels(t.Context(), "/isolated", &app)
		if _, ok := acpOptions.Load(app.Binding); ok || app.Ready || len(app.Models) > 0 || strings.Contains(sent.String(), "authenticate") {
			t.Fatal("exposed choices after revocation")
		}
	}
}

func TestACPCatalogReadsGroupedAndLegacyChoicesWithoutTools(t *testing.T) {
	for _, frame := range []string{
		`{"sessionId":"test","configOptions":[{"id":"model","options":[{"options":[{"value":"one","name":"One"},{"value":"one"}]}]},{"id":"two","category":"mode","options":[{"value":"two"}]}]}`,
		`{"sessionId":"test","models":{"availableModels":[{"modelId":"one","name":"One"},{"modelId":"one"},{"modelId":"bad id"}]}}`,
	} {
		s, sent := acpTranscript("copilot", acpReply(1, frame))
		catalog, err := s.catalog(t.Context(), "/isolated")
		if err != nil || !slices.Equal(catalog.Models, []string{"one"}) || catalog.ModelLabels["one"] != "One" ||
			!strings.Contains(sent.String(), `"mcpServers":[]`) || strings.Contains(sent.String(), "prompt") {
			t.Fatal(catalog, err, sent.String())
		}
	}
}

func cursorState(model, speed, effort string) string {
	options := ""
	if model == "grok-4.7" {
		options = `,{"id":"context","currentValue":"256k","options":[{"value":"256k"}]},
			{"id":"thinking","currentValue":"true","options":[{"value":"true"},{"value":"false"}]},
			{"id":"fast","currentValue":"` + speed + `","options":[{"value":"true"},{"value":"false"}]},
			{"id":"reasoning_effort","currentValue":"` + effort + `","options":[{"value":"low"},{"value":"high"}]}`
	}
	return `{"configOptions":[{"id":"model","category":"model","currentValue":"` + model + `","options":[{"value":"default"},{"value":"grok-4.7"}]}` + options + `]}`
}

func TestCursorAppliesOnlyOfferedParametersAndExplicitEffort(t *testing.T) {
	s, sent := acpTranscript("cursor", acpReply(1, cursorListing),
		acpReply(2, cursorState("grok-4.7", "false", "high")),
		acpReply(3, cursorState("grok-4.7", "true", "high")),
		acpReply(4, cursorState("grok-4.7", "true", "low")))
	s.id = "test"
	s.req = Request{Model: fast, Effort: "low", current: func() bool { return true }}
	var initial acpSettings
	if err := json.Unmarshal([]byte(cursorState("default", "", "")), &initial); err != nil {
		t.Fatal(err)
	}
	if err := s.configure(t.Context(), initial); err != nil {
		t.Fatal(err)
	}
	var changes []string
	for frame := range strings.Lines(sent.String()) {
		var msg struct {
			Method string
			Params struct{ ConfigID, Value string }
		}
		if json.Unmarshal([]byte(frame), &msg) != nil {
			t.Fatal("invalid frame")
		}
		if msg.Method == "session/set_config_option" {
			changes = append(changes, msg.Params.ConfigID+"="+msg.Params.Value)
		}
	}
	if !slices.Equal(changes, []string{"model=grok-4.7", "fast=true", "reasoning_effort=low"}) {
		t.Fatal(changes)
	}
}

func TestCursorRejectsForgedAndStaleSettingsBeforeSwitching(t *testing.T) {
	var initial acpSettings
	if err := json.Unmarshal([]byte(cursorState("default", "", "")), &initial); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"grok-4.7[mode=yolo]", "grok-4.7[approval_mode=auto]", "grok-4.7[fast=true,fast=false]", "grok-4.7[context=1m]", "grok-4.7[fast=invalid]", "grok-4.7[effort=high;foo]", "missing[]"} {
		s, sent := acpTranscript("cursor", acpReply(1, cursorListing))
		s.req.Model = id
		if err := s.configure(t.Context(), initial); !errors.Is(err, invalid) || strings.Contains(sent.String(), "session/set") {
			t.Fatal(id, err, sent.String())
		}
	}
}

func TestCursorRollsBackRejectedVariant(t *testing.T) {
	s, sent := acpTranscript("cursor", acpReply(1, cursorListing),
		acpReply(2, cursorState("grok-4.7", "false", "high")),
		acpReply(3, cursorState("grok-4.7", "false", "high")),
		acpReply(4, cursorState("default", "", "")))
	s.id = "test"
	s.req = Request{Model: fast, current: func() bool { return true }}
	var state acpSettings
	if err := json.Unmarshal([]byte(cursorState("default", "", "")), &state); err != nil {
		t.Fatal(err)
	}
	if err := s.configure(t.Context(), state); !errors.Is(err, protocolError) || !strings.Contains(sent.String(), `"value":"default"`) {
		t.Fatal(err, sent.String())
	}
}

func TestModelCacheExpiresWithItsSettingsAndNeverCrossesAccounts(t *testing.T) {
	now := time.UnixMilli(1_800_000_000_000)
	account := t.Name()
	defer acpOptions.Delete(account)
	catalog := modelCatalog{ModelsCheckedAt: now.UnixMilli(), Models: []string{fast}, ModelLabels: map[string]string{fast: "Grok"}, ModelEfforts: map[string][]string{fast: {"high"}}}
	acpOptions.Store(account, catalog)
	app := App{ID: "cursor", Binding: account, Ready: true, modelCatalog: cachedModels(account, now.Add(55*time.Minute))}
	s, _ := acpTranscript("cursor", `{"jsonrpc":"2.0","id":1,"error":{"code":-32603}}`)
	s.refreshModels(t.Context(), "/isolated", &app)
	if app.ModelsCheckedAt != now.UnixMilli() || app.ModelLabels[fast] != "Grok" || !slices.Equal(app.ModelEfforts[fast], []string{"high"}) {
		t.Fatal("transient failure lost or extended existing options")
	}
	for _, got := range []modelCatalog{cachedModels(account, now.Add(time.Hour)), cachedModels(account, now.Add(-time.Second)), cachedModels(account+"-other", now)} {
		if len(got.Models)+len(got.ModelLabels)+len(got.ModelEfforts) != 0 {
			t.Fatal("expired or foreign model options")
		}
	}
}
