package migration

import (
	"bytes"
	"crypto/rand"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalTransferReconciliation(t *testing.T) {
	root, _ := filepath.EvalSymlinks(t.TempDir())
	key := bytes.Repeat([]byte{42}, 32)
	db, err := store.Open(root, "target", key)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	b := upgrade.Batch{Manifest: upgrade.Manifest{Namespace: strings.Repeat("a", 64), Schema: 132, Version: 1, Purpose: upgrade.Trackers, Mapping: upgrade.Revision, Challenge: rand.Text() + rand.Text(), Instance: "target", Digest: strings.Repeat("b", 64), Operation: rand.Text()}}
	defer b.Clear()
	tracker := LegacyTracker{ID: "tk_123456abcdef", Name: "Example", Kind: "github", BaseURL: "https://api.github.com", Deployment: "cloud", AccountID: "99992222", Settings: []byte("{}"), Version: 0, TokenVersion: 1, Token: []byte("private-token-canary")}
	if err = trackerRecords(&b, []LegacyTracker{tracker}); err != nil {
		t.Fatal(err)
	}
	ok := func() error { return nil }
	if _, e := publish(t.Context(), db, &b, func() error { return errTrust }); e == nil {
		t.Fatal("revoked approval")
	}
	if rows, e := ListTrackers(db); e != nil || len(rows) > 0 {
		t.Fatal("partial activation")
	}
	if r, e := publish(t.Context(), db, &b, ok); e != nil || r.NeedsAction != 1 || r.Credentials != 1 {
		t.Fatal(r, e)
	}
	rows, e := ListTrackers(db)
	if e != nil || len(rows) != 1 || rows[0].Account != "…2222" || rows[0].Host != "github.com" || rows[0].Reason != "verify" {
		t.Fatal("review needed")
	}
	if e = ActivateTracker(t.Context(), db, "unknown", "sample/one"); e == nil {
		t.Fatal("unknown binding")
	}
	if _, e = publish(t.Context(), db, &b, ok); e == nil {
		t.Fatal("operation replay")
	}
	b.Manifest.Operation = rand.Text()
	if r, e := publish(t.Context(), db, &b, ok); e != nil || r.AlreadyMapped != 1 || r.Credentials != 0 {
		t.Fatal("identical retry", e)
	}
	for _, bad := range []string{"service", "pointer", "replacement", "origin", "version"} {
		migrated := protectedTracker{}
		if upgrade.Decode(b.Records[0], &migrated) != nil {
			t.Fatal("bad setup")
		}
		switch bad {
		case "service":
			migrated.Token.OwnerKind = "connection"
		case "pointer":
			migrated.Token.Pointer = "/auth"
		case "replacement":
			migrated.Token.Value = []byte("changed")
		case "origin":
			migrated.BaseURL = "https://api.github.com@invalid.example"
		case "version":
			migrated.Token.Version = 0
		}
		other := upgrade.Batch{Manifest: b.Manifest}
		other.Manifest.Operation = rand.Text()
		other.Manifest.Size = 0
		other.Manifest.Entries = nil
		if other.Add(b.Manifest.Entries[0], migrated) != nil {
			t.Fatal("bad re-encode")
		}
		if _, e := publish(t.Context(), db, &other, ok); e == nil {
			t.Fatal("accepted", bad)
		}
	}
	for _, suffix := range []string{"", "-wal"} {
		raw, _ := os.ReadFile(filepath.Join(root, "workspace.db"+suffix))
		if bytes.Contains(raw, tracker.Token) {
			t.Fatal("unsealed credential")
		}
	}
}
func TestLocalRecordsStayOutOfServices(t *testing.T) {
	b := upgrade.Batch{}
	if serviceRecords(&b, []LegacyService{{ID: "one", Reason: secretIntegrity, Config: []byte("bad"), Secrets: map[string][]byte{"/token": []byte("private-value")}}}) != nil || len(b.Records) != 1 || bytes.Contains(b.Records[0], []byte("private-value")) || bytes.Contains(b.Records[0], []byte("bad")) {
		t.Fatal("blocked material disclosed")
	}
}
