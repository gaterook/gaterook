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
	if !app.CachedModels().Valid(app.ID, app.Binding, time.Now()) {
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
		s.refreshModels(t.Context(), "/isolated", &app)
		if app.Ready || len(app.Models) > 0 || strings.Contains(sent.String(), "authenticate") {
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
	catalog := modelCatalog{ModelsCheckedAt: now.UnixMilli(), Models: []string{fast}, ModelLabels: map[string]string{fast: "Grok"}, ModelEfforts: map[string][]string{fast: {"high"}}}
	app := App{ID: "cursor", Binding: account, Ready: true, modelCatalog: catalog}
	cache := app.CachedModels()
	if !cache.Valid(app.ID, account, now.Add(55*time.Minute)) {
		t.Fatal("early expiry")
	}
	s, _ := acpTranscript("cursor", `{"jsonrpc":"2.0","id":1,"error":{"code":-32603}}`)
	s.refreshModels(t.Context(), "/isolated", &app)
	if app.ModelsCheckedAt != now.UnixMilli() || app.ModelLabels[fast] != "Grok" || !slices.Equal(app.ModelEfforts[fast], []string{"high"}) {
		t.Fatal("transient failure lost or extended existing options")
	}
	if cache.Valid(app.ID, account, now.Add(time.Hour)) || cache.Valid(app.ID, account, now.Add(-time.Second)) || cache.Valid(app.ID, account+"-other", now) {
		t.Fatal("expired or foreign model options")
	}
}

func TestAntigravityRefreshesMissingModelsBeforePrompt(t *testing.T) {
	const empty = `{"sessionId":"same","configOptions":[{"id":"mode","type":"select","currentValue":"default"}]}`
	const models = `{"sessionId":"same","configOptions":[{"id":"model","type":"select","currentValue":"gemini","options":[{"value":"gemini","name":"Gemini"}]}]}`
	session := func(last string) (*acpSession, *output) {
		s, sent := acpTranscript("antigravity", acpReply(1, empty), acpReply(2, "{}"), acpReply(3, last), acpReply(4, `{"stopReason":"end_turn"}`))
		s.hello.AgentCapabilities.SessionCapabilities.Close = json.RawMessage("{}")
		s.hello.AgentCapabilities.SessionCapabilities.Resume = json.RawMessage("{}")
		s.req.current = func() bool { return true }
		return s, sent
	}
	t.Run("picker", func(t *testing.T) {
		s, sent := session(models)
		app := App{ID: "antigravity", Ready: true}
		s.refreshModels(t.Context(), "/isolated", &app)
		if !slices.Equal(app.Models, []string{"gemini"}) || app.DefaultModel != "gemini" || app.Opened != "same" || app.ModelsCheckedAt == 0 {
			t.Fatal(app)
		}
		if strings.Count(sent.String(), "session/new") != 1 || strings.Contains(sent.String(), "prompt") {
			t.Fatal(sent.String())
		}
	})
	t.Run("continue", func(t *testing.T) {
		s, sent := session(models)
		b, _, err := openBridge(t.Context(), Request{current: s.req.current}, nil)
		if err != nil {
			t.Fatal(err)
		}
		s.bridge = b
		b.initialized = true
		b.reach(b.toolsListed())
		state, err := s.open(t.Context(), "/isolated", b.endpoint(), "same")
		if err != nil {
			t.Fatal(err)
		}
		if b.reach(b.toolsListed()) {
			t.Fatal("reused the old worker's tool channel")
		}
		b.initialized = true
		b.reach(b.toolsListed())
		s.req.Model = "gemini"
		if err := s.configure(t.Context(), state); err != nil {
			t.Fatal(err)
		}
		var result struct{ StopReason string }
		if err := s.call(t.Context(), "session/prompt", fields{"sessionId": s.id}, &result); err != nil || result.StopReason != "end_turn" {
			t.Fatal(err, result)
		}
		wire := sent.String()
		if strings.Count(wire, "session/resume") != 2 || strings.Count(wire, b.endpoint()) != 2 ||
			strings.Count(wire, "session/prompt") != 1 || strings.Contains(wire, "session/new") {
			t.Fatal(wire)
		}
	})
	t.Run("bounded", func(t *testing.T) {
		s, sent := session(empty)
		catalog, err := s.catalog(t.Context(), "/isolated")
		if err != nil || len(catalog.Models) != 0 || strings.Count(sent.String(), "session/close") != 1 {
			t.Fatal(err, sent.String())
		}
	})
	t.Run("account changed", func(t *testing.T) {
		s, sent := session(models)
		s.req.current = func() bool { return s.seq == 1 }
		if _, err := s.catalog(t.Context(), "/isolated"); err != accountChanged || strings.Contains(sent.String(), "session/resume") {
			t.Fatal(err, sent.String())
		}
	})
}
