package workspace

import (
	"encoding/json"
	"slices"
)

// preferences names the records that the window may read and write, with the check of a new value. Every other record
// of the profile stays out of its reach.
var preferences = map[string]func(json.RawMessage) bool{
	"filters":   func(value json.RawMessage) bool { return len(value) > 0 && value[0] == '[' },
	"tasksMine": func(value json.RawMessage) bool { return string(value) == "true" || string(value) == "false" },
	"recent":    recent,
}

// recent checks the IDs of the tasks and chats that were open last. No titles are kept: a title would outlive the
// access to its ticket.
func recent(value json.RawMessage) bool {
	var ids []string
	if json.Unmarshal(value, &ids) != nil || ids == nil || len(ids) > 6 {
		return false
	}
	for i, id := range ids {
		if id == "" || len(id) > 180 || slices.Contains(ids[:i], id) {
			return false
		}
	}
	return true
}
