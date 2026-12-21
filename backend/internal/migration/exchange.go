package migration

import (
	"context"
	"crypto/rand"
	"maps"
	"net/url"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

// The service projector deliberately accepts neither a tracker token nor
// any workspace metadata. Do not serialize the snapshot itself.
func serviceRecords(b *upgrade.Batch, rows []LegacyService) error {
	for _, x := range rows {
		s := upgrade.Service{Kind: "connection", ID: x.ID, Version: x.Version, Reason: x.Reason}
		if x.Reason == "" || x.Reason == needsSignIn && x.Type == "mcp-server" && len(x.Secrets) == 0 {
			s.Name = x.Name
			s.Type = x.Type
			s.Environment = x.Env
			s.Enabled = x.Enabled
			s.Config = x.Config
			s.Metadata = x.Metadata
			s.MCP = x.MCP
			s.Policy = x.Policy
			for _, path := range slices.Sorted(maps.Keys(x.Secrets)) {
				s.Fields = append(s.Fields, upgrade.Field{OwnerKind: "connection", OwnerID: x.ID, Pointer: path, Version: x.SecretVersions[path], Value: x.Secrets[path]})
			}
		}
		if e := b.Add(s.Entry(), s); e != nil {
			return e
		}
	}
	return nil
}

type protectedTracker struct {
	ID, Name, Kind, BaseURL, Deployment, Login, AccountID, Reason string
	Version                                                       int64
	Settings                                                      []byte
	Token                                                         *upgrade.Field
}

func trackerRecords(b *upgrade.Batch, rows []LegacyTracker) error {
	for _, x := range rows {
		t := protectedTracker{ID: x.ID, Name: x.Name, Kind: x.Kind, BaseURL: x.BaseURL, Deployment: x.Deployment, Login: x.Login, AccountID: x.AccountID, Version: x.Version, Reason: x.Reason, Settings: x.Settings}
		e := upgrade.Entry{Kind: "tracker", ID: t.ID, Version: t.Version, Type: t.Kind, Reason: t.Reason}
		if len(x.Token) > 0 {
			if x.Reason != "" {
				return upgrade.Denied
			}
			t.Token = &upgrade.Field{OwnerKind: "tracker", OwnerID: t.ID, Pointer: "/token", Version: x.TokenVersion, Value: x.Token}
			e.Fields = 1
		}
		if err := b.Add(e, t); err != nil {
			return err
		}
	}
	return nil
}
func compoundID(account, id string) string { return upgrade.Hash([]byte(account + "\x00" + id)) }
func metadataRecords(b *upgrade.Batch, s *LegacySnapshot) error {
	for _, a := range s.Accounts {
		if e := b.Add(upgrade.Entry{Kind: "account", ID: a.ID, Version: a.Version, Reason: a.Reason}, a); e != nil {
			return e
		}
	}
	for _, f := range s.Scopes {
		if e := b.Add(upgrade.Entry{Kind: "scope", ID: compoundID(f.ConnectionID, f.ScopeKey), Version: f.Version, Reason: f.Reason}, f); e != nil {
			return e
		}
	}
	for _, w := range s.Workflows {
		if e := b.Add(upgrade.Entry{Kind: "workflow", ID: compoundID(w.ConnectionID, w.IssueID), Reason: w.Reason}, w); e != nil {
			return e
		}
	}
	for _, r := range s.Runs {
		if e := b.Add(upgrade.Entry{Kind: "run", ID: r.ID, Version: r.Version, Reason: r.Reason}, r); e != nil {
			return e
		}
	}
	return nil
}
func Export(c *upgrade.Channel, s *LegacySnapshot) (upgrade.Receipt, error) {
	b := upgrade.Batch{Manifest: upgrade.Manifest{Schema: s.Schema, Namespace: s.Namespace}}
	defer b.Clear()
	var err error
	switch c.Grant.Purpose {
	case upgrade.Services:
		err = serviceRecords(&b, s.Services)
	case upgrade.Trackers:
		err = trackerRecords(&b, s.Trackers)
	case upgrade.History:
		err = metadataRecords(&b, s)
	default:
		err = upgrade.Denied
	}
	if err != nil {
		return upgrade.Receipt{}, err
	}
	return c.Export(&b, s.Check)
}

// LocalRecord is encrypted as one authenticated unit including the principal,
// origin, original row, field revision and target identity. Dormant imports
// confer no filesystem, network, agent execution or live issue authority.
type LocalRecord struct {
	Activated                           bool
	ID, Namespace, InputDigest, Mapping string
	Revision                            int64
	Tracker                             *protectedTracker
	Account                             *LegacyAccount
	Scope                               *LegacyScope
	Workflow                            *LegacyWorkflow
	Run                                 *LegacyRun
}

func (r *LocalRecord) clear() {
	if r.Tracker != nil && r.Tracker.Token != nil {
		clear(r.Tracker.Token.Value)
	}
}
func (r *LocalRecord) decode(e upgrade.Entry, b []byte) bool {
	if len(b) != e.Size || upgrade.Hash(b) != e.Digest || e.Kind != "tracker" && e.Fields != 0 {
		return false
	}
	switch e.Kind {
	case "tracker":
		t := &protectedTracker{}
		r.Tracker = t
		if upgrade.Decode(b, t) != nil || !legacyTrackerID.MatchString(t.ID) || t.ID != e.ID || t.Version != e.Version || t.Reason != e.Reason || t.Kind != e.Type {
			return false
		}
		if t.Reason != "" {
			return t.Token == nil && e.Fields == 0 && slices.Contains([]string{rowIntegrity, secretIntegrity, needsSignIn, externalReference, "ORIGIN_REVIEW"}, t.Reason)
		}
		u, err := url.Parse(t.BaseURL)
		if err != nil || u.User != nil || t.Deployment != "cloud" || t.AccountID == "" || t.Version < 0 {
			return false
		}
		if !(t.Kind == "jira" && publicTenant.MatchString(t.BaseURL) && strings.Contains(t.Login, "@") || t.Kind == "github" && t.BaseURL == "https://api.github.com" && t.Login == "") {
			return false
		}
		config, ok := decodeLegacy(t.Settings)
		settings, object := config.(rowFields)
		if !ok || !object || settings["auth"] != nil || settings["cloudId"] != nil || settings["allowPrivate"] != nil && settings["allowPrivate"] != false {
			return false
		}
		f := t.Token
		return e.Fields == 1 && f != nil && f.OwnerKind == "tracker" && f.OwnerID == t.ID && f.Pointer == "/token" && f.Version > 0 && len(f.Value) > 0 && len(f.Value) <= 8192
	case "account":
		a := &LegacyAccount{}
		r.Account = a
		return upgrade.Decode(b, a) == nil && a.ID == e.ID && a.Version == e.Version && a.Reason == e.Reason && legacyAccountID.MatchString(a.ID)
	case "scope":
		f := &LegacyScope{}
		r.Scope = f
		return upgrade.Decode(b, f) == nil && compoundID(f.ConnectionID, f.ScopeKey) == e.ID && f.Version == e.Version && f.Reason == e.Reason
	case "workflow":
		w := &LegacyWorkflow{}
		r.Workflow = w
		return upgrade.Decode(b, w) == nil && compoundID(w.ConnectionID, w.IssueID) == e.ID && w.Reason == e.Reason
	case "run":
		a := &LegacyRun{}
		r.Run = a
		return upgrade.Decode(b, a) == nil && a.ID == e.ID && a.Version == e.Version && a.Reason == e.Reason && legacyRunID.MatchString(a.ID) && a.validTranscript()
	}
	return false
}

type LocalIndex struct {
	Keys     []string
	Receipts []upgrade.Receipt
}

func publish(ctx context.Context, db *store.Store, b *upgrade.Batch, check func() error) (upgrade.Receipt, error) {
	m := b.Manifest
	var failed upgrade.Receipt
	if m.Purpose != upgrade.Trackers && m.Purpose != upgrade.History || !m.Valid(m.Purpose, m.Instance, m.Challenge, "") || len(m.Entries) != len(b.Records) || check == nil {
		return failed, upgrade.Denied
	}
	receipt := upgrade.Receipt{Purpose: m.Purpose, Instance: m.Instance, Operation: m.Operation, Plan: m.Plan(), Inventory: len(m.Entries)}
	var index LocalIndex
	rev, err := db.Get("migration/local", &index)
	if err != nil {
		return failed, err
	}
	for _, prior := range index.Receipts {
		if prior.Operation == m.Operation {
			return failed, upgrade.Denied
		}
	}
	changes := []store.Change{}
	for i, e := range m.Entries {
		key := "migration/" + m.Purpose + "/" + m.Namespace + "/" + e.Kind + "/" + e.ID
		r := &LocalRecord{ID: rand.Text(), Namespace: m.Namespace, Mapping: m.Mapping, InputDigest: e.Digest, Revision: 1}
		defer r.clear()
		if !r.decode(e, b.Records[i]) {
			return failed, upgrade.Denied
		}
		if e.Reason != "" && e.Reason != needsSignIn && e.Reason != "ORIGIN_REVIEW" && e.Reason != externalReference {
			receipt.Blocked++
			continue
		}
		var old LocalRecord
		n, err := db.Get(key, &old)
		old.clear()
		if err != nil {
			return failed, err
		}
		if n > 0 {
			if (n != 1 && !(n == 2 && old.Activated && old.Tracker != nil)) || old.Revision != n || old.InputDigest != e.Digest || old.Namespace != m.Namespace || old.Mapping != m.Mapping || !slices.Contains(index.Keys, key) {
				return failed, errConflict
			}
			receipt.AlreadyMapped++
			continue
		}
		if slices.Contains(index.Keys, key) {
			return failed, errConflict
		}
		index.Keys = append(index.Keys, key)
		changes = append(changes, store.Change{Name: key, Value: r})
		receipt.Credentials += e.Fields
		if e.Kind == "tracker" || e.Kind == "account" || e.Kind == "scope" {
			receipt.NeedsAction++
		} else {
			receipt.Disabled++
		}
	}
	index.Receipts = append(index.Receipts, receipt)
	changes = append(changes, store.Change{Name: "migration/local", Expected: rev, Value: index})
	if err = db.Publish(ctx, changes, check); err != nil {
		return failed, err
	}
	return receipt, nil
}
func ReceiveLocal(ctx context.Context, db *store.Store, c *upgrade.Channel, profile string) error {
	if c.Grant.Purpose != upgrade.Trackers && c.Grant.Purpose != upgrade.History {
		return upgrade.Denied
	}
	return c.Import(profile, func(m upgrade.Manifest) error { return c.Fresh() }, func(b *upgrade.Batch, approve func() error) (upgrade.Receipt, error) {
		return publish(ctx, db, b, approve)
	})
}
