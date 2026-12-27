package trackers

import (
	"bytes"
	"encoding/json"
	"testing"
)

// A row that is kept for the next start has no text that somebody wrote about the ticket.
func TestARowHasNoTexts(t *testing.T) {
	issue := Issue{ID: "a.10.1.1", Key: "GR-1", Title: "Export refunds", Status: "Done", Phase: "done", Assignees: []string{"You"},
		Description: "private text", Editable: "private text", Comments: []Comment{{Body: "private text"}}, Files: []File{{Name: "private text"}}, Reporter: "private text"}
	data, err := json.Marshal(issue.Row())
	if err != nil || bytes.Contains(data, []byte("private text")) {
		t.Fatalf("a row says too much: %s %v", data, err)
	}
	if row := issue.Row(); row.Key != "GR-1" || row.Title != issue.Title || row.Phase != "done" || len(row.Assignees) != 1 {
		t.Fatalf("a row says too little: %+v", row)
	}
}

func TestTheLaterReadingOfATicketCounts(t *testing.T) {
	at := func(revision string) Issue { return Issue{Revision: revision} }
	for _, c := range []struct {
		one, other string
		newer      bool
	}{
		{"2026-12-27T15:00:01.000+0100", "2026-12-27T15:00:00.000+0100", true},
		{"2026-12-27T15:00:00.000+0100", "2026-12-27T15:00:00.000+0100", false},
		// The offset of a site changes with the season.
		{"2026-12-27T14:30:00.000+0000", "2026-12-27T15:00:00.000+0100", true},
		{"2026-12-27T14:00:01Z", "2026-12-27T14:00:00Z", true},
		{"", "2026-12-27T14:00:00Z", false},
	} {
		if at(c.one).Newer(at(c.other)) != c.newer {
			t.Error(c)
		}
	}
}
