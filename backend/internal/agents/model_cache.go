package agents

import (
	"slices"
	"time"
)

// An installation of version 1 kept neither the default model nor the modes.
const catalogFormat = 2

// CachedModels contains only the authenticated account binding and the
// sanitized picker projection. It never represents a live connection.
type CachedModels struct {
	Format        int
	Binding       string
	ClaudeVersion string `json:"claudeVersion,omitempty"`
	modelCatalog
}

func (a App) CachedModels() CachedModels {
	entry := CachedModels{Format: catalogFormat, Binding: a.Binding, modelCatalog: a.modelCatalog}
	// Claude reports its CLI version in the same handshake as the model list.
	if a.ID == claudeID && claudeVersion.MatchString(a.Version) {
		entry.ClaudeVersion = a.Version
	}
	return entry
}

func (c CachedModels) matches(binding string, now time.Time) bool {
	age := now.Sub(time.UnixMilli(c.ModelsCheckedAt))
	return c.Format == catalogFormat && binding != "" && binding == c.Binding && len(c.Models) > 0 && age >= 0 && age < time.Hour
}

// Valid checks data read from an older installation before it can reach the
// renderer or participate in the preflight check for a new conversation.
func (c CachedModels) Valid(id, binding string, now time.Time) bool {
	if !Supported(id) || !c.matches(binding, now) || len(c.Models) > 512 {
		return false
	}
	seen := make(map[string]bool, len(c.Models))
	for _, model := range c.Models {
		if seen[model] || !validModel(id, model) {
			return false
		}
		seen[model] = true
	}
	for model, label := range c.ModelLabels {
		if !seen[model] || !modelLabel.MatchString(label) {
			return false
		}
	}
	validLevels := func(levels []string) bool {
		for i, level := range levels {
			if !validEffort(level) || slices.Contains(levels[:i], level) {
				return false
			}
		}
		return true
	}
	for model, levels := range c.ModelEfforts {
		if !seen[model] || !validLevels(levels) {
			return false
		}
	}
	for _, some := range [][]string{c.FastModels, c.UltraModels} {
		for i, model := range some {
			if !seen[model] || slices.Contains(some[:i], model) {
				return false
			}
		}
	}
	return (c.DefaultModel == "" || seen[c.DefaultModel]) && validLevels(c.Efforts)
}

// Applying the catalog leaves account verification and the original expiry untouched.
func (c CachedModels) attach(app *App) bool {
	if !c.matches(app.Binding, time.Now()) {
		return false
	}
	app.modelCatalog = c.modelCatalog
	return true
}

// AttachACP supplements a live ACP identity check. Codex and Claude
// perform fresh model validation during run preflight.
func (c CachedModels) AttachACP(app *App) bool {
	_, acp := providers[app.ID]
	return acp && app.Ready && c.attach(app)
}

// Preview exposes choices while startup probes are in flight. Even the
// account label and runner metadata must come from live discovery.
func (c CachedModels) Preview(id, binding string) (App, bool) {
	if !c.matches(binding, time.Now()) || !Supported(id) {
		return App{}, false
	}
	name := providers[id].name
	switch id {
	case "codex":
		name = "Codex"
	case claudeID:
		name = "Claude Desktop"
	}
	return App{ID: id, Name: name, modelCatalog: c.modelCatalog}, true
}
