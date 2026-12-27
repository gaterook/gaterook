package agents

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

// A ticket needs no large model. A small one has it written in a few seconds, where
// the default model of an app can think for most of a minute.

// ErrNoSmallModel ends a quick answer before the prompt leaves this computer.
var ErrNoSmallModel = errors.New("This AI app offers no small model.")

// claudeSmall is Claude Code's own name for its latest small model.
const claudeSmall = "haiku"

// The order also determines the default when the person has not chosen a model.
var smallFamilies = []*regexp.Regexp{
	regexp.MustCompile(`\bluna\b`),
	regexp.MustCompile(`\bhaiku\b`),
	regexp.MustCompile(`\bhelium\b`),
	regexp.MustCompile(`\bhydrogen\b`),
	regexp.MustCompile(`^gemini\b.*\bflash\b`),
	regexp.MustCompile(`^gpt\b.*\bmini\b`),
	regexp.MustCompile(`^gpt\b.*\bnano\b`),
}

// ValidDraftModel checks the preference and request format. Before sending any
// words, the runner also checks the choice against the current account's catalog.
func ValidDraftModel(agent, model string) bool {
	if !Supported(agent) {
		return false
	}
	if model == "" {
		return true
	}
	if !modelID.MatchString(model) {
		return false
	}
	if agent == claudeID {
		return model == claudeSmall || strings.HasPrefix(model, "claude-haiku-") && claudeRelease.MatchString(model)
	}
	return slices.ContainsFunc(smallFamilies, func(family *regexp.Regexp) bool { return family.MatchString(model) })
}

// latestSmall keeps one release per family. Cursor's settings are not part
// of the release, and two speeds of one model count only once.
func (c modelCatalog) latestSmall(agent string) []string {
	// Claude's alias follows the current release even if older IDs have version numbers.
	if agent == claudeID && slices.Contains(c.Models, claudeSmall) {
		return []string{claudeSmall}
	}
	var choices []string
	for _, family := range smallFamilies {
		best, latest := "", []int(nil)
		for _, id := range c.Models {
			name, _, _ := strings.Cut(id, "[")
			if !family.MatchString(name) {
				continue
			}
			if release := numbers(name); best == "" || slices.Compare(release, latest) > 0 {
				best, latest = id, release
			}
		}
		if best != "" && !slices.Contains(choices, best) {
			choices = append(choices, best)
		}
	}
	return choices
}

// Cursor lists variants during discovery but selects the family in a session.
// A draft always chooses its own effort, independent of the chat settings.
func draftID(agent, model string) string {
	if agent == "cursor" {
		model, _, _ = strings.Cut(model, "[")
	}
	return model
}

type draftModel struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// Derive the menu for both live and cached catalogs. Never trust a saved list of
// small models or require a second provider probe to show it.
func (a App) MarshalJSON() ([]byte, error) {
	type app App
	var models []draftModel
	for _, model := range a.latestSmall(a.ID) {
		id := draftID(a.ID, model)
		if ValidDraftModel(a.ID, id) {
			models = append(models, draftModel{id, cmp.Or(a.ModelLabels[model], id)})
		}
	}
	return json.Marshal(struct {
		app
		DraftModels []draftModel `json:"draftModels,omitempty"`
	}{app(a), models})
}

// A missing explicit choice must not silently select a different small model.
func (c modelCatalog) quickModel(agent, chosen string) (string, error) {
	for _, model := range c.latestSmall(agent) {
		if chosen == "" || draftID(agent, model) == chosen {
			return model, nil
		}
	}
	if chosen != "" {
		return "", ErrNoSmallModel
	}
	return "", nil
}

// light returns the level with the least thinking that still reads a request well. It
// is empty where the model has no such level.
func light(levels []string) string {
	for _, level := range []string{"low", "minimal", "none"} {
		if slices.Contains(levels, level) {
			return level
		}
	}
	return ""
}

// listen waits for the words of a request that began without them. The account is
// confirmed once more after that, because the person may have taken minutes.
func (r *Request) listen(ctx context.Context) error {
	if r.Words == nil {
		return nil
	}
	words, pictures, err := r.Words(ctx)
	if err != nil {
		return err
	}
	if !validPrompt(words) {
		return invalid
	}
	if r.Prompt, r.Pictures = words, pictures; r.current == nil || !r.current() {
		return accountChanged
	}
	return nil
}

const cursorConfig = "cli-config.json"

// cursorSmall has the model of the last quick answer by profile, as Cursor writes it
// down. To choose it again takes Cursor up to three seconds.
var cursorSmall sync.Map

// ownSettings gives a single answer a copy of Cursor's settings. Cursor opens every
// session with the model chosen last, so without the copy the small model would become
// the default of the chats.
func (p *providerSpec) ownSettings(profile, scratch string, quick bool) error {
	p.settings = scratch
	root, err := os.OpenRoot(profile)
	if err != nil {
		return unavailable
	}
	defer root.Close()
	// Without the second one Cursor asks its service for the same values first.
	for _, name := range []string{cursorConfig, "statsig-cache.json"} {
		raw, err := root.ReadFile(".cursor/" + name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return unavailable
		}
		if known, ok := cursorSmall.Load(profile); ok && quick && name == cursorConfig {
			var all map[string]json.RawMessage
			if json.Unmarshal(raw, &all) == nil && all != nil {
				all["selectedModel"] = known.(json.RawMessage)
				raw, _ = json.Marshal(all)
			}
		}
		if os.WriteFile(filepath.Join(scratch, name), raw, 0600) != nil {
			return unavailable
		}
	}
	return nil
}

// keepSmall remembers the model that Cursor has just written down for a quick answer.
func (p providerSpec) keepSmall(profile string) {
	raw, err := os.ReadFile(filepath.Join(p.settings, cursorConfig))
	var saved struct{ SelectedModel json.RawMessage }
	if err == nil && json.Unmarshal(raw, &saved) == nil && len(saved.SelectedModel) > 0 {
		cursorSmall.Store(profile, saved.SelectedModel)
	}
}
