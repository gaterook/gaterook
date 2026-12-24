package agents

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var (
	modelID        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$`)
	modelLabel     = regexp.MustCompile(`^[\pL\pN .,:_()/+\[\]·–-]{1,128}$`)
	parameterValue = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,32}$`)
	digits         = regexp.MustCompile(`\d+`)
)

// numbers reads the numbers in a version or in the name of a model.
func numbers(name string) (list []int) {
	for _, part := range digits.FindAllString(name, -1) {
		n, _ := strconv.Atoi(part)
		list = append(list, n)
	}
	return list
}

// Match the workspace's persisted model limit. Only providers that advertise
// bracketed IDs can use them. Never treat a parameter as an arbitrary ACP field.
func validModel(agent, id string) bool {
	if len(id) > 128 {
		return false
	}
	switch agent {
	case claudeID:
		id = strings.TrimSuffix(id, "[1m]")
	case "cursor":
		var ok bool
		id, _, ok = cursorVariant(id)
		if !ok {
			return false
		}
	}
	return modelID.MatchString(id)
}

func validEffort(level string) bool {
	switch level {
	case "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra":
		return true
	}
	return false
}

// ValidPreference checks the shape of a saved level, not whether a model of the
// provider offers it. An empty level is the default.
func ValidPreference(agent, effort string) bool {
	return Supported(agent) && (effort == "" || validEffort(effort))
}

func (a *App) addModel(id, label string) bool {
	if len(a.Models) >= 512 || !validModel(a.ID, id) || slices.Contains(a.Models, id) {
		return false
	}
	a.Models = append(a.Models, id)
	if label = strings.TrimSpace(label); label != id && modelLabel.MatchString(label) {
		if a.ModelLabels == nil {
			a.ModelLabels = make(map[string]string)
		}
		a.ModelLabels[id] = label
	}
	return true
}

func cursorParameter(id string) bool {
	switch id {
	case "context", "reasoning_effort", "reasoning", "effort", "thinking", "fast":
		return true
	}
	return false
}

type cursorSetting struct{ id, value string }

func cursorVariant(model string) (string, []cursorSetting, bool) {
	base, tail, bracket := strings.Cut(model, "[")
	if !bracket {
		return base, nil, true
	}
	tail, closed := strings.CutSuffix(tail, "]")
	if !closed {
		return "", nil, false
	}
	var params []cursorSetting
	if tail != "" {
		for item := range strings.SplitSeq(tail, ",") {
			id, value, _ := strings.Cut(item, "=")
			if !cursorParameter(id) || !parameterValue.MatchString(value) || slices.ContainsFunc(params, func(p cursorSetting) bool { return p.id == id }) {
				return "", nil, false
			}
			params = append(params, cursorSetting{id, value})
		}
	}
	return base, params, true
}
