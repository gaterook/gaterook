package agents

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

var tabActions = []string{"scroll_up", "scroll_down", "scroll_top", "scroll_bottom", "links", "open_link"}
var windowActions = []string{
	"request_access", "left", "right", "focus", "maximize", "list_buttons", "press_button", "screenshot",
	"mouse_move", "click", "double_click", "scroll", "drag", "type_text",
}

// BrowserAction is the only agent-controlled part of a desktop command.
// A missing coordinate must stay distinct from the left or top edge.
type BrowserAction struct {
	Action string `json:"action"`
	Ref    string `json:"ref,omitempty"`
	Button string `json:"button,omitempty"`
	X      *int   `json:"x,omitempty"`
	Y      *int   `json:"y,omitempty"`
	EndX   *int   `json:"endX,omitempty"`
	EndY   *int   `json:"endY,omitempty"`
	Delta  *int   `json:"delta,omitempty"`
	Text   string `json:"text,omitempty"`
}

func (a BrowserAction) Input() bool {
	return a.X != nil || a.Text != ""
}

// ParseBrowserAction is shared by the protocol and the workspace authority.
// JSON v2 rejects malformed Unicode, duplicate names and case substitutions.
// Count the exact arguments too, including extra empty or null fields.
func ParseBrowserAction(name string, data []byte) BrowserAction {
	var a BrowserAction
	var keys map[string]jsontext.Value
	if len(data) > 4096 || json.Unmarshal(data, &a, json.RejectUnknownMembers(true)) != nil || json.Unmarshal(data, &keys) != nil {
		return BrowserAction{}
	}
	actions := tabActions
	if name == "workspace_app_window" {
		actions = windowActions
	} else if name != "workspace_user_tab" {
		return BrowserAction{}
	}
	if !slices.Contains(actions, a.Action) {
		return BrowserAction{}
	}
	point := func(v *int) bool { return v != nil && *v >= 0 && *v <= 999 }
	plain := func(v string) bool {
		return len(v) > 0 && len(v) <= 512 && strings.IndexFunc(v, func(r rune) bool {
			return unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp)
		}) < 0
	}
	var ok bool
	switch a.Action {
	case "open_link":
		ok = len(keys) == 2 && len(a.Ref) <= 512 && strings.TrimSpace(a.Ref) != ""
	case "press_button":
		ok = len(keys) == 2 && plain(a.Button) && strings.TrimSpace(a.Button) == a.Button && utf8.RuneCountInString(a.Button) <= 100
	case "type_text":
		ok = len(keys) == 2 && plain(a.Text)
	case "click", "double_click", "mouse_move":
		ok = len(keys) == 3 && point(a.X) && point(a.Y)
	case "scroll":
		ok = len(keys) == 4 && point(a.X) && point(a.Y) && a.Delta != nil && *a.Delta != 0 && *a.Delta >= -10 && *a.Delta <= 10
	case "drag":
		ok = len(keys) == 5 && point(a.X) && point(a.Y) && point(a.EndX) && point(a.EndY) && (*a.X != *a.EndX || *a.Y != *a.EndY)
	default:
		ok = len(keys) == 1
	}
	if !ok {
		return BrowserAction{}
	}
	return a
}
