package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

const (
	one   = "acme.10.1.1"
	two   = "acme.10.2.2"
	other = "other.20.3.3"
)

func jiraAccount(id, scope, container string) trackers.Binding {
	return trackers.Binding{Account: trackers.Account{ID: id, Provider: "jira", Method: "token", Host: id + ".atlassian.net", Scopes: []string{scope}}, Containers: map[string]string{scope: container}}
}

// ticketWorkspace has a run on each of three tickets of two accounts.
func ticketWorkspace(t *testing.T) *Service {
	t.Helper()
	s := runWorkspace(t)
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{one, two, other} {
		st.Runs = append(st.Runs, run{summary: summary{ID: "run-" + id, Ticket: id, Agent: "codex", Status: "Failed"}})
	}
	if err := errors.Join(s.DB.Put("state", n, st), s.DB.Put("bindings", 0, []trackers.Binding{jiraAccount("acme", "GR", "10"), jiraAccount("other", "WEB", "20")})); err != nil {
		t.Fatal(err)
	}
	return s
}

func ticket(id, revision, status string) trackers.Issue {
	return trackers.Issue{ID: id, Source: "jira", Key: "GR", Revision: revision, Title: "Title of " + id, Status: status, Description: "text of the ticket"}
}

func (s *Service) heard(method, id string, view any, err error) {
	raw, _ := json.Marshal(map[string]string{"id": id})
	s.hear(method, raw, view, err)
	s.jobs.Wait()
}

// firstTickets is what a window that has just opened gets to know.
func firstTickets(t *testing.T, s *Service) map[string]string {
	t.Helper()
	snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte(`{"includeModels":true}`))
	if err != nil {
		t.Fatal(err)
	}
	wire := encodeRun(t, snap)
	if bytes.Contains(wire, []byte("text of the ticket")) {
		t.Fatal("the first answer has the text of a ticket")
	}
	var first struct{ KnownTickets map[string]trackers.Issue }
	if err := json.Unmarshal(wire, &first); err != nil {
		t.Fatal(err)
	}
	status := map[string]string{}
	for id, issue := range first.KnownTickets {
		status[id] = issue.Status
	}
	return status
}

// The window begins with what the ticket systems said last, also after a restart. Otherwise old work asks for something
// until they have answered again.
func TestAWindowBeginsWithWhatTheTicketsSaidLast(t *testing.T) {
	s := ticketWorkspace(t)
	const early, late, latest = "2026-12-27T10:00:00.000+0100", "2026-12-27T11:00:00.000+0100", "2026-12-27T12:00:00.000+0100"
	if known := firstTickets(t, s); len(known) != 0 {
		t.Fatal("something is known before anybody has asked", known)
	}
	s.heard("issue.list", "acme", trackers.Page{Issues: []trackers.Issue{ticket(one, late, "Done"), ticket("acme.10.9.9", late, "To Do")}}, nil)
	want := map[string]string{one: "Done"}
	if known := firstTickets(t, s); !maps.Equal(known, want) {
		t.Fatal("not only the tickets of runs are known", known)
	}
	if snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}")); err != nil || bytes.Contains(encodeRun(t, snap), []byte("knownTickets")) {
		t.Fatal("every look at the workspace carries the tickets", err)
	}
	// An answer from before the ticket was closed comes late.
	s.heard("issue.get", one, ticket(one, early, "In Progress"), nil)
	if known := firstTickets(t, s); !maps.Equal(known, want) {
		t.Fatal("an older answer counted", known)
	}
	s.heard("issue.transition", one, ticket(one, latest, "In Review"), nil)

	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(s.Root, "test", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	next := &Service{Root: s.Root, DB: db, Ctx: t.Context()}
	if err := next.Recover(); err != nil {
		t.Fatal(err)
	}
	if known := firstTickets(t, next); !maps.Equal(known, map[string]string{one: "In Review"}) {
		t.Fatal("a restart has lost the tickets", known)
	}
	st, n, err := next.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Runs = slices.DeleteFunc(st.Runs, func(r run) bool { return r.Ticket == one })
	if err := next.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	if known := firstTickets(t, next); len(known) != 0 {
		t.Fatal("a ticket is known without a run", known)
	}
}

// What was known goes with the account, the project and the access. The record is no way around them.
func TestKnownTicketsGoWithTheirAccess(t *testing.T) {
	const now = "2026-12-27T10:00:00.000+0100"
	all := []string{one, two, other}
	for name, c := range map[string]struct {
		change func(t *testing.T, s *Service)
		left   []string
	}{
		"nothing happens": {func(*testing.T, *Service) {}, all},
		"the account is disconnected": {func(t *testing.T, s *Service) {
			if err := s.DB.Put("bindings", 1, []trackers.Binding{jiraAccount("other", "WEB", "20")}); err != nil {
				t.Fatal(err)
			}
			s.heard("integration.disconnect", "acme", []trackers.Account{}, nil)
			// This answer was on its way.
			s.heard("issue.list", "acme", trackers.Page{Issues: []trackers.Issue{ticket(one, now, "Done")}}, nil)
		}, []string{other}},
		"another project is selected": {func(t *testing.T, s *Service) {
			if err := s.DB.Put("bindings", 1, []trackers.Binding{jiraAccount("acme", "OPS", "11"), jiraAccount("other", "WEB", "20")}); err != nil {
				t.Fatal(err)
			}
			s.heard("integration.result", "acme", []trackers.Account{}, nil)
		}, []string{other}},
		"the sign-in does not count any more": {func(_ *testing.T, s *Service) { s.heard("issue.transition", two, nil, errors.New("AUTH_REQUIRED")) }, []string{other}},
		"the account may not list tickets":    {func(_ *testing.T, s *Service) { s.heard("issue.list", "acme", nil, errors.New("DENIED")) }, []string{other}},
		"the account may not see one ticket":  {func(_ *testing.T, s *Service) { s.heard("issue.get", two, nil, errors.New("DENIED")) }, []string{one, other}},
		"the account may not move a ticket":   {func(_ *testing.T, s *Service) { s.heard("issue.transition", two, nil, errors.New("DENIED")) }, all},
		"the ticket system has no time":       {func(_ *testing.T, s *Service) { s.heard("issue.list", "acme", nil, errors.New("RATE_LIMITED")) }, all},
	} {
		t.Run(name, func(t *testing.T) {
			s := ticketWorkspace(t)
			for _, id := range all {
				s.heard("issue.get", id, ticket(id, now, "In Progress"), nil)
			}
			c.change(t, s)
			if known := slices.Sorted(maps.Keys(firstTickets(t, s))); !slices.Equal(known, slices.Sorted(slices.Values(c.left))) {
				t.Fatal("known", known)
			}
			var kept map[string]trackers.Issue
			if _, err := s.DB.Get(knownTicketsKey, &kept); err != nil || len(kept) != len(c.left) {
				t.Fatal("stored", kept, err)
			}
		})
	}
	// The connections decide in any case, whoever has changed them.
	s := ticketWorkspace(t)
	s.heard("issue.get", one, ticket(one, now, "Done"), nil)
	if err := s.DB.Put("bindings", 1, []trackers.Binding{}); err != nil {
		t.Fatal(err)
	}
	if known := firstTickets(t, s); len(known) != 0 {
		t.Fatal("a ticket of a disconnected account shows", known)
	}
}
