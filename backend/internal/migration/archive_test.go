package migration

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

func archiveStore(t *testing.T) *store.Store {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	key := make([]byte, 32)
	rand.Read(key)
	db, err := store.Open(home, "synthetic", key)
	must(t, err)
	t.Cleanup(func() { db.Close() })
	return db
}

func saveArchive(t *testing.T, db *store.Store, runs []LegacyRun) {
	t.Helper()
	b := upgrade.Batch{Manifest: upgrade.Manifest{Version: 1, Schema: 132, Mapping: upgrade.Revision, Purpose: upgrade.History, Namespace: strings.Repeat("a", 64), Instance: "example", Operation: rand.Text(), Challenge: rand.Text(), Digest: strings.Repeat("b", 64)}}
	defer b.Clear()
	must(t, metadataRecords(&b, &LegacySnapshot{Runs: runs}))
	_, err := publish(t.Context(), db, &b, func() error { return nil })
	must(t, err)
}

func TestArchivePages(t *testing.T) {
	db := archiveStore(t)
	var runs []LegacyRun
	for i := range 52 {
		runs = append(runs, LegacyRun{ID: fmt.Sprintf("dr_%012d", i), CreatedAt: int64(1000 + i), Agent: "codex", State: "ready", Version: 1})
	}
	last := &runs[len(runs)-1]
	last.LastSeq = 48
	for i := range 48 {
		last.Events = append(last.Events, LegacyEvent{ID: fmt.Sprintf("item-%d", i), Seq: int64(i + 1), Kind: "text", Text: strings.Repeat("A synthetic example. ", 1500), Final: true, Position: int64(i)})
	}
	saveArchive(t, db, runs)
	first, err := Archive(db, "", 0)
	must(t, err)
	page := first.(archivePage[archiveRun])
	if len(page.Rows) != 50 || !page.More || page.Rows[0].CreatedAt != 1051 || page.Rows[0].Events != 48 || page.Rows[0].ID == last.ID {
		t.Fatal("wrong archive page")
	}
	value, err := Archive(db, "", 50)
	must(t, err)
	if end := value.(archivePage[archiveRun]); len(end.Rows) != 2 || end.More {
		t.Fatal("wrong final page")
	}
	seen := 0
	for {
		value, err := Archive(db, page.Rows[0].ID, seen)
		must(t, err)
		messages := value.(archivePage[archiveItem])
		data, err := json.Marshal(messages)
		must(t, err)
		if len(data) > archiveMaxBytes || len(messages.Rows) == 0 || messages.Rows[0].Text != last.Events[0].Text {
			t.Fatal("bounded projection")
		}
		seen += len(messages.Rows)
		if !messages.More {
			break
		}
	}
	if seen != 48 {
		t.Fatal("lost messages")
	}
}

func TestArchiveScope(t *testing.T) {
	db := archiveStore(t)
	items := []LegacyEvent{
		{Kind: "user", Text: "Unreleased ticket details", Final: true},
		{Kind: "question", Text: "Unreleased ticket details", Answer: "private", Final: true},
		{Kind: "plan", Steps: []LegacyStep{{Text: "Unreleased ticket details", Status: "pending"}}},
	}
	for i := range items {
		items[i].ID = fmt.Sprintf("e-%d", i)
		items[i].Seq = int64(i + 1)
		items[i].Position = int64(i + 1)
	}
	run := LegacyRun{ID: testRun, LastSeq: int64(len(items)), Agent: "not-a-provider", State: "working", ConnectionID: testTracker, IssueKey: "TEST-42", Version: 1, Events: items}
	saveArchive(t, db, []LegacyRun{run})
	value, err := Archive(db, "", 0)
	must(t, err)
	row := value.(archivePage[archiveRun]).Rows[0]
	if row.Agent != "unknown" || row.State != "interrupted" || row.Events != len(items) {
		t.Fatal("untrusted labels exposed")
	}
	value, err = Archive(db, row.ID, 0)
	must(t, err)
	for _, item := range value.(archivePage[archiveItem]).Rows {
		if item.Text != archiveItemHidden && item.Text != archiveTicketHidden {
			t.Fatal("ticket data exposed")
		}
	}
	for _, id := range []string{testRun, "../store", "migration/local", rand.Text(), testTracker, " "} {
		if _, err := Archive(db, id, 0); err == nil {
			t.Fatal("untrusted archive target accepted")
		}
	}
	for _, offset := range []int{-1, 100, 1 << 30} {
		if _, err := Archive(db, row.ID, offset); err == nil {
			t.Fatal("invalid offset accepted")
		}
	}
	if _, err := Archive(archiveStore(t), row.ID, 0); err == nil {
		t.Fatal("target escaped its local profile")
	}
	var index LocalIndex
	_, err = db.Get("migration/local", &index)
	must(t, err)
	if len(index.Keys) != 1 {
		t.Fatal("missing test index")
	}
	must(t, db.Put(index.Keys[0], 1, LocalRecord{ID: row.ID, Run: &run}))
	if _, err := Archive(db, row.ID, 0); err == nil {
		t.Fatal("replacement record accepted")
	}
}

func TestArchiveSuppressesUntrustedFields(t *testing.T) {
	for _, e := range []LegacyEvent{
		{Kind: "text", Text: "Authorization: Bearer hidden", Final: true},
		{Kind: "tool", Text: "unsafe", Final: true},
		{Kind: "question", Text: "Answer?", Answer: "password=private", Final: true},
		{Kind: "text", Text: "provisional"},
		{Kind: "text", Text: "<script>unsafe</script>", Final: true},
		{Kind: "plan", Steps: []LegacyStep{{Status: "run", Text: "unsafe"}}},
		{Kind: "user", Text: "hidden", Redacted: true},
	} {
		if archiveText(e, false).Text != archiveItemHidden {
			t.Fatal("unsafe history item")
		}
	}
}

func TestRehearsalReportScope(t *testing.T) {
	s := &LegacySnapshot{
		Services: []LegacyService{{ID: "private", Reason: "private"}, {Reason: needsSignIn}},
		Trackers: []LegacyTracker{{ID: "private"}},
		Runs:     []LegacyRun{{ID: "private", Reason: "HISTORY_SEQUENCE"}},
	}
	var b bytes.Buffer
	reportRehearsal(&b, upgrade.Services, s)
	if b.String() != "rehearsal connection BLOCKED count=1\nrehearsal connection SIGN_IN_REQUIRED count=1\n" {
		t.Fatal("rehearsal scope")
	}
	b.Reset()
	reportRehearsal(&b, upgrade.History, s)
	if b.String() != "rehearsal run HISTORY_SEQUENCE count=1\n" {
		t.Fatal("rehearsal scope")
	}
}

func TestArchiveHeaderOnly(t *testing.T) {
	for _, issue := range []string{"HISTORY_INTEGRITY", "HISTORY_SEQUENCE"} {
		db := archiveStore(t)
		run := LegacyRun{ID: testRun, Version: 2, Agent: "codex", State: "ready", OmittedEvents: 5, TranscriptIssue: issue}
		saveArchive(t, db, []LegacyRun{run})
		value, err := Archive(db, "", 0)
		must(t, err)
		row := value.(archivePage[archiveRun]).Rows[0]
		if row.TranscriptIssue != issue || row.State != "ready" || row.Events != 0 {
			t.Fatal("header quarantine unavailable")
		}
		value, err = Archive(db, row.ID, 0)
		must(t, err)
		if items := value.(archivePage[archiveItem]); items.More || len(items.Rows) != 0 {
			t.Fatal("quarantined events exposed")
		}
		var report bytes.Buffer
		reportRehearsal(&report, upgrade.History, &LegacySnapshot{Runs: []LegacyRun{run}})
		if !strings.Contains(report.String(), "header-only "+issue+" count=1") {
			t.Fatal("missing quarantine count")
		}
	}
}

func TestInvalidTranscriptRejectedByImporter(t *testing.T) {
	base := LegacyRun{ID: testRun, Version: 3, Agent: "codex", State: "ready", LastSeq: 7, Events: []LegacyEvent{{ID: "b", Kind: "user", Position: 1, Seq: 7, Final: true}, {ID: "a", Kind: "text", Position: 3, Seq: 4, Final: true}}}
	decode := func(r LegacyRun, version int64) bool {
		b, err := upgrade.Encode(r)
		must(t, err)
		e := upgrade.Entry{Kind: "run", ID: testRun, Version: version, Size: len(b), Digest: upgrade.Hash(b)}
		return (&LocalRecord{}).decode(e, b)
	}
	if !decode(base, 3) || decode(base, 2) {
		t.Fatal("version mismatch or legitimate sparse ordering rejected")
	}
	for _, mutate := range []func(*LegacyRun){
		func(x *LegacyRun) { x.TranscriptIssue = "HISTORY_INTEGRITY" },
		func(x *LegacyRun) { x.TranscriptIssue = "HISTORY_SEQUENCE" },
		func(x *LegacyRun) { x.TranscriptIssue = "unreported" },
		func(x *LegacyRun) { x.Version = -1 },
		func(x *LegacyRun) { x.Events[0].Seq = 8 },
		func(x *LegacyRun) { x.Events[0].Seq = 4 },
		func(x *LegacyRun) { x.Events[0].ID = "a" },
		func(x *LegacyRun) { x.Events[1].Position = 1 },
		func(x *LegacyRun) { x.Events[1].Kind = "tool" },
		func(x *LegacyRun) { x.Events[0].Generation = -1 },
	} {
		r := base
		r.Events = append([]LegacyEvent(nil), base.Events...)
		mutate(&r)
		if decode(r, r.Version) {
			t.Fatal("accepted malformed archive")
		}
	}
}
