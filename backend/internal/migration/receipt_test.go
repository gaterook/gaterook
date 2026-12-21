package migration

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/store"
)

type fakePeer struct {
	key                          ed25519.PublicKey
	revoked, revokeOnRead, stale bool
}

func (p *fakePeer) Current(context.Context, Binding, Transfer) (ed25519.PublicKey, error) {
	if p.revoked {
		return nil, errTrust
	}
	return p.key, nil
}

func (p *fakePeer) Readback(context.Context, Transfer, ServiceRow) error {
	if p.revokeOnRead {
		p.revoked = true
	}
	if p.stale {
		return errStale
	}
	return nil
}

func receiptFixture(t *testing.T) receipt {
	t.Helper()
	raw, err := os.ReadFile("../../contracts/migration/connection-receipt.json")
	must(t, err)
	var sample receipt
	must(t, json.Unmarshal(raw, &sample, json.RejectUnknownMembers(true)))
	return sample
}

func TestServiceJournal(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	key := make([]byte, 32)
	rand.Read(key)
	open := func() *store.Store {
		db, err := store.Open(home, "profile", key)
		must(t, err)
		t.Cleanup(func() { db.Close() })
		return db
	}
	db := open()
	sample := receiptFixture(t)
	b := Binding{"grai-service-receipt-v1", "issuer", "recipient", "device", "person", rand.Text() + rand.Text(), time.Now().UTC().Add(time.Minute)}
	id := sample.MigrationID
	must(t, BeginService(db, b, sample.Transfer, sample.Rows))
	other := b
	other.Principal = "different-user"
	if BeginService(db, other, sample.Transfer, sample.Rows) != errConflict {
		t.Fatal("substitution accepted")
	}
	other.Expires = time.Now().Add(-time.Minute)
	if BeginService(db, other, sample.Transfer, sample.Rows) != errTrust {
		t.Fatal("expired grant")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	peer := &fakePeer{key: pub}
	raw, err := json.Marshal(envelope{b, sample})
	must(t, err)
	check := func(payload, sig []byte, want error) {
		t.Helper()
		counts, complete, err := ReconcileService(t.Context(), db, peer, id, payload, sig)
		if !errors.Is(err, want) || complete || want != nil && counts != (Totals{}) || want == nil && counts != sample.Counts {
			t.Errorf("got %+v complete=%v err=%v, expected %v", counts, complete, err, want)
		}
	}
	sig := ed25519.Sign(priv, raw)
	check(append(bytes.Clone(raw), ' '), sig, errTrust)
	for _, pair := range [][2]string{
		{"issuer", "untrusted"}, {"recipient", "wrong"}, {"device", "wrong"}, {"person", "wrong"}, {"instance-B", "another"}, {"ep_default", "alternate"},
		{"orders-db-k3", "fake"}, {"postgres", "tracker"}, {"connection", "tracker_connection"}, {"cn_A", "cn_B"}, {"policy-A", "policy-B"},
		{`"renamed":false,`, ""}, {`"target":null`, `"target":{}`}, {`"errors":1`, `"errors":0`}, {`"rows":`, `"secret":"canary","rows":`},
		{`"errors":1`, `"errors":1,"errors":1`},
	} {
		payload := bytes.Replace(raw, []byte(pair[0]), []byte(pair[1]), 1)
		if bytes.Equal(raw, payload) {
			t.Fatal("no substitution", pair)
		}
		check(payload, ed25519.Sign(priv, payload), errTrust)
	}
	peer.stale = true
	check(raw, sig, errStale)
	peer.stale = false
	peer.revokeOnRead = true
	check(raw, sig, errTrust)
	peer.revoked = false
	peer.revokeOnRead = false
	must(t, db.Close())
	db = open()
	must(t, BeginService(db, b, sample.Transfer, sample.Rows))
	check(raw, sig, nil)
	check(raw, sig, nil)
	changed := append(bytes.Clone(raw), ' ')
	check(changed, ed25519.Sign(priv, changed), errConflict)
	var saved Journal
	rev, err := db.Get(journalKey(id), &saved)
	must(t, err)
	if rev != 2 || saved.Counts != sample.Counts {
		t.Fatal("unexpected writes", rev)
	}
	peer.revoked = true
	check(raw, sig, errTrust)
}

func TestIndependentInventory(t *testing.T) {
	sample := receiptFixture(t)
	valid := sample
	valid.Rows = sample.Rows[:2]
	valid.Counts = Totals{Inventory: 2, Active: 1, Disabled: 1, Renamed: 1}
	if complete, err := valid.reconcile(valid.Rows); err != nil || !complete {
		t.Fatal(err)
	}
	if _, err := valid.reconcile(sample.Rows); err == nil {
		t.Fatal("omitted records accepted")
	}
	for name, edit := range map[string]func(*receipt){
		"new rights":          func(r *receipt) { r.Rows[1].Controls.Write = "allow" },
		"duplicate name":      func(r *receipt) { r.Rows[1].SafeName = r.Rows[0].SafeName },
		"ambiguous target":    func(r *receipt) { r.Rows[1].Target.ID = r.Rows[0].SafeName },
		"unknown environment": func(r *receipt) { r.Rows[0].Environment = nil },
		"unknown account":     func(r *receipt) { r.Rows[1].SourceKind = "agent_account" },
		"unknown credential":  func(r *receipt) { r.Rows[0].Credentials = Credentials{"unknown", 0} },
		"missing prior":       func(r *receipt) { r.Rows[3].Prior = "" },
		"wrong total":         func(r *receipt) { r.Counts.Blocked = 0 },
		"wrong version":       func(r *receipt) { r.Rows[0].SourceVersion = "1.0" },
	} {
		t.Run(name, func(t *testing.T) {
			report := receiptFixture(t)
			edit(&report)
			if _, err := report.reconcile(report.Rows); err == nil {
				t.Fatal("invalid report accepted")
			}
		})
	}
}
