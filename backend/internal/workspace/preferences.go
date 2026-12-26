package workspace

import (
	"encoding/json"
	"slices"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// preferences names the records that the window may read and write, with the check of a new value. Every other record
// of the profile stays out of its reach.
var preferences = map[string]func(json.RawMessage) bool{
	"filters":   func(value json.RawMessage) bool { return len(value) > 0 && value[0] == '[' },
	"tasksMine": func(value json.RawMessage) bool { return string(value) == "true" || string(value) == "false" },
	"recent":    recent,
	"newTicket": newTicket,
	"ticketDrafter": func(value json.RawMessage) bool {
		var choice draftChoice
		return ipc.Decode(value, &choice) == nil && agents.ValidDraftModel(choice.Agent, choice.Model)
	},
}

// newTicket checks where the next new ticket starts: an account and one of its projects or repositories. The window
// takes a place that is gone by now for none.
func newTicket(value json.RawMessage) bool {
	var place struct{ Account, Scope string }
	return ipc.Decode(value, &place) == nil && len(value) > 0 && value[0] == '{' && len(place.Account) <= 180 && len(place.Scope) <= 200
}

// recent checks the IDs of the tasks and chats that were open last. No titles are kept: a title would outlive the
// access to its ticket.
func recent(value json.RawMessage) bool {
	var ids []string
	if json.Unmarshal(value, &ids) != nil || ids == nil || len(ids) > 12 {
		return false
	}
	for i, id := range ids {
		if id == "" || len(id) > 180 || slices.Contains(ids[:i], id) {
			return false
		}
	}
	return true
}
