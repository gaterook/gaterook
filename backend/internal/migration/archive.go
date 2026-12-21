package migration

import (
	"cmp"
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

const (
	archivePageRows     = 50
	archiveMaxBytes     = 250000
	archiveTicketHidden = "Verify access to the ticket to view this message."
	archiveItemHidden   = "Message unavailable."
)

var (
	archiveTarget    = regexp.MustCompile(`^[A-Z2-7]{26,64}$`)
	archiveNamespace = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type archivePage[T any] struct {
	Rows []T  `json:"rows"`
	More bool `json:"more"`
}

type archiveRun struct {
	TranscriptIssue string `json:"transcriptIssue"`
	ID              string `json:"id"`
	Agent           string `json:"agent"`
	State           string `json:"state"`
	CreatedAt       int64  `json:"createdAt"`
	Events          int    `json:"events"`
}

type archiveItem struct {
	Kind string `json:"kind"`
	Text string `json:"text"`
}

// Archive resolves opaque target IDs within the current encrypted store. The
// index and each record must authenticate independently. Never construct a
// storage key from the caller's input or read a credential for a history view.
func Archive(db *store.Store, id string, cursor int) (any, error) {
	if db == nil || cursor < 0 || cursor > 200000 || (id != "" && !archiveTarget.MatchString(id)) {
		return nil, upgrade.Denied
	}
	var index LocalIndex
	if _, err := db.Get("migration/local", &index); err != nil || len(index.Keys) > 100000 {
		return nil, upgrade.Denied
	}
	entries := make([]archiveRun, 0)
	ids := map[string]bool{}
	var selected *LegacyRun
	for _, key := range index.Keys {
		const prefix = "migration/" + upgrade.History + "/"
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		path := strings.Split(strings.TrimPrefix(key, prefix), "/")
		if len(path) != 3 || path[1] != "run" {
			continue
		}
		if !archiveNamespace.MatchString(path[0]) || !legacyRunID.MatchString(path[2]) || len(entries) >= 10000 {
			return nil, upgrade.Denied
		}
		var record LocalRecord
		rev, err := db.Get(key, &record)
		record.clear()
		run := record.Run
		if err != nil || rev != 1 || record.Revision != 1 || record.Mapping != upgrade.Revision || record.Namespace != path[0] ||
			!archiveTarget.MatchString(record.ID) || ids[record.ID] || run == nil || run.ID != path[2] || run.Reason != "" || !run.validTranscript() ||
			record.Tracker != nil || record.Account != nil || record.Workflow != nil || record.Scope != nil {
			return nil, upgrade.Denied
		}
		raw, err := upgrade.Encode(run)
		verified := err == nil && len(raw) <= 2<<20 && upgrade.Hash(raw) == record.InputDigest
		clear(raw)
		if !verified {
			return nil, upgrade.Denied
		}
		ids[record.ID] = true
		entries = append(entries, archiveSummary(record.ID, run))
		if id == record.ID {
			selected = run
		}
	}
	if id == "" {
		slices.SortFunc(entries, func(a, b archiveRun) int {
			if a.CreatedAt != b.CreatedAt {
				return cmp.Compare(b.CreatedAt, a.CreatedAt)
			}
			return strings.Compare(a.ID, b.ID)
		})
		if cursor > len(entries) {
			return nil, upgrade.Denied
		}
		end := min(cursor+archivePageRows, len(entries))
		return archivePage[archiveRun]{Rows: entries[cursor:end], More: end < len(entries)}, nil
	}
	if selected == nil || cursor > len(selected.Events) {
		return nil, upgrade.Denied
	}
	return archiveDialogue(selected, cursor), nil
}

func archiveSummary(id string, r *LegacyRun) archiveRun {
	out := archiveRun{ID: id, TranscriptIssue: r.TranscriptIssue, Events: len(r.Events), State: "interrupted", Agent: "unknown"}
	if r.CreatedAt >= 0 && r.CreatedAt <= 253402300799999 {
		out.CreatedAt = r.CreatedAt
	}
	switch r.Agent {
	case "codex", "claude", "claude-code", "cursor", "copilot", "github-copilot", "antigravity":
		out.Agent = r.Agent
	}
	switch r.State {
	case "ready", "failed", "stopped", "discarded", "handed-off", "interrupted":
		out.State = r.State
	}
	return out
}

func archiveDialogue(r *LegacyRun, cursor int) archivePage[archiveItem] {
	page := archivePage[archiveItem]{Rows: make([]archiveItem, 0, archivePageRows)}
	// A verified import proves local provenance, never current tracker access.
	// A disconnected account, a deleted tracker or a stale ticket association
	// cannot fall back to the local-only view.
	ticketBound := r.TrackerKind != "" || r.ConnectionID != "" || r.IssueKey != "" || r.ScopeKey != ""
	used := 64
	for _, event := range r.Events[cursor:] {
		if len(page.Rows) >= archivePageRows {
			break
		}
		item := archiveText(event, ticketBound)
		data, err := json.Marshal(item)
		size := len(data) + 1
		clear(data)
		if err != nil || size+64 > archiveMaxBytes {
			item.Text = archiveItemHidden
			size = 128
		}
		if used+size > archiveMaxBytes {
			break
		}
		used += size
		page.Rows = append(page.Rows, item)
	}
	page.More = cursor+len(page.Rows) < len(r.Events)
	return page
}

// Plain text only. Never include answer controls, tool requests, links,
// attachment references, endpoint details, branch names or local identifiers.
func archiveText(e LegacyEvent, ticketBound bool) archiveItem {
	item := archiveItem{Kind: e.Kind, Text: archiveItemHidden}
	switch e.Kind {
	case "text", "user", "question", "plan":
	default:
		item.Kind = "text"
		return item
	}
	if ticketBound {
		item.Text = archiveTicketHidden
		return item
	}
	if e.Redacted || !e.Final && e.Kind == "text" {
		return item
	}
	text := e.Text
	switch e.Kind {
	case "question":
		if e.Answer != "" {
			text += "\n" + e.Answer
		}
	case "plan":
		steps := make([]string, 0, len(e.Steps))
		for _, step := range e.Steps {
			if !slices.Contains([]string{"completed", "in_progress", "pending"}, step.Status) {
				return item
			}
			steps = append(steps, step.Text)
		}
		text = strings.Join(steps, "\n")
	}
	if historyText(text) && strings.TrimSpace(text) != "" {
		item.Text = text
	}
	return item
}
