package agents

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"slices"
	"strings"
)

var tabActions = []string{"scroll_up", "scroll_down", "scroll_top", "scroll_bottom", "links", "open_link"}

// BrowserAction is the only agent-controlled part of a command for a personal tab.
type BrowserAction struct {
	Action string `json:"action"`
	Ref    string `json:"ref,omitempty"`
}

// ParseBrowserAction is shared by the protocol and the workspace authority.
// JSON v2 rejects malformed Unicode, duplicate names and case substitutions.
// Count the exact arguments too, including extra empty or null fields.
func ParseBrowserAction(name string, data []byte) BrowserAction {
	var a BrowserAction
	var keys map[string]jsontext.Value
	if name != "workspace_user_tab" || len(data) > 4096 || json.Unmarshal(data, &a, json.RejectUnknownMembers(true)) != nil || json.Unmarshal(data, &keys) != nil ||
		!slices.Contains(tabActions, a.Action) {
		return BrowserAction{}
	}
	ok := len(keys) == 1
	if a.Action == "open_link" {
		ok = len(keys) == 2 && len(a.Ref) <= 512 && strings.TrimSpace(a.Ref) != ""
	}
	if !ok {
		return BrowserAction{}
	}
	return a
}
