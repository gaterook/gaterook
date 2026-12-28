package workspace

import (
	"bytes"
	"encoding/json"
	"maps"
	"strings"
	"sync"

	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

const knownTicketsKey = "known-tickets-v1"

// The first answer to the window has to stay small, so it tells about the tickets of the latest runs only.
const mostKnownTickets = 300

// knownTickets is what the ticket systems have said last about the tickets of runs. The window begins with it: only its
// ticket tells whether old work is over, and a ticket system answers a second after the window is there. The record holds
// what a row of a list shows, encrypted like everything else. It is no proof of access, so every request still asks the
// ticket system.
type knownTickets struct {
	mu       sync.Mutex
	rows     map[string]trackers.Issue
	revision int64
}

func (s *Service) restoreTickets() {
	s.tickets.mu.Lock()
	defer s.tickets.mu.Unlock()
	var data json.RawMessage
	rev, err := s.DB.Get(knownTicketsKey, &data)
	s.tickets.rows, s.tickets.revision = map[string]trackers.Issue{}, rev
	if err != nil || rev == 0 {
		return
	}
	// The ticket systems tell everything again, so a damaged record must not keep the workspace closed.
	var rows map[string]trackers.Issue
	if json.Unmarshal(data, &rows) == nil && rows != nil {
		s.tickets.rows = rows
	}
}

// begun names the tickets of the latest runs.
func (st *state) begun() map[string]bool {
	tickets := make(map[string]bool)
	for i := len(st.Runs) - 1; i >= 0 && len(tickets) < mostKnownTickets; i-- {
		if ticket := st.Runs[i].Ticket; ticket != "" {
			tickets[ticket] = true
		}
	}
	return tickets
}

// hear takes note of what a ticket system has just answered. The window does not wait for that.
func (s *Service) hear(method string, raw json.RawMessage, view any, err error) {
	var about struct{ ID string }
	if json.Unmarshal(raw, &about) != nil {
		return
	}
	account, _, _ := strings.Cut(about.ID, ".")
	forget := func(gone func(id string) bool) {
		s.jobs.Go(func() {
			s.updateTickets(func(rows map[string]trackers.Issue) {
				maps.DeleteFunc(rows, func(id string, _ trackers.Issue) bool { return gone(id) })
			})
		})
	}
	if err != nil {
		reads := method == "issue.list" || method == "issue.get"
		switch code := err.Error(); {
		case about.ID == "":
		// Without a sign-in that counts, nobody knows what the account can still see.
		case code == "AUTH_REQUIRED", code == "DENIED" && method == "issue.list":
			forget(func(id string) bool { return strings.HasPrefix(id, account+".") })
		case code == "DENIED" && reads:
			forget(func(id string) bool { return id == about.ID })
		}
		return
	}
	if strings.HasPrefix(method, "issue.") && trackers.Mutates(method) {
		s.askSoon()
	}
	var told []trackers.Issue
	switch answer := view.(type) {
	case trackers.Page:
		told = answer.Issues
	case trackers.Issue:
		told = []trackers.Issue{answer}
	}
	switch {
	case len(told) > 0:
		s.jobs.Go(func() {
			s.updateTickets(func(rows map[string]trackers.Issue) {
				for _, issue := range told {
					// Two answers can come in the wrong order.
					if known, ok := rows[issue.ID]; !ok || !known.Newer(issue) {
						rows[issue.ID] = issue.Row()
					}
				}
			})
		})
	case strings.HasPrefix(method, "integration.") && trackers.Mutates(method):
		forget(func(string) bool { return false })
	}
}

// updateTickets changes the record in one step. It drops what belongs to no run any more, or to no connected account and
// selected project. The connections are read last, so nothing of a disconnected account comes back.
func (s *Service) updateTickets(change func(rows map[string]trackers.Issue)) {
	st, _, err := s.read()
	if err != nil {
		return
	}
	begun := st.begun()
	s.tickets.mu.Lock()
	defer s.tickets.mu.Unlock()
	rows := maps.Clone(s.tickets.rows)
	change(rows)
	var bindings []trackers.Binding
	if _, err := s.DB.Get("bindings", &bindings); err != nil {
		return
	}
	keep(rows, begun, bindings)
	before, _ := json.Marshal(s.tickets.rows)
	after, err := json.Marshal(rows)
	if err != nil || bytes.Equal(before, after) {
		return
	}
	s.tickets.rows = rows
	if s.DB.Put(knownTicketsKey, s.tickets.revision, rows) == nil {
		s.tickets.revision++
	}
}

func keep(rows map[string]trackers.Issue, begun map[string]bool, bindings []trackers.Binding) {
	maps.DeleteFunc(rows, func(id string, _ trackers.Issue) bool { return !begun[id] || !trackers.Listed(bindings, id) })
}

// addKnownTickets tells a window that has just opened what is known about the tickets of runs.
func (s *Service) addKnownTickets(snap map[string]any, st *state) {
	var bindings []trackers.Binding
	if _, err := s.DB.Get("bindings", &bindings); err != nil {
		return
	}
	s.tickets.mu.Lock()
	rows := maps.Clone(s.tickets.rows)
	s.tickets.mu.Unlock()
	keep(rows, st.begun(), bindings)
	if len(rows) > 0 {
		addIfSmall(snap, "knownTickets", rows)
	}
}

// addIfSmall adds what a window can do without. It never crowds out the workspace itself in a large first answer.
func addIfSmall(snap map[string]any, name string, value any) {
	snap[name] = value
	if data, err := json.Marshal(snap); err != nil || len(data) > ipc.MaxReplyBytes-256 {
		delete(snap, name)
	}
}
