package migration

import (
	"context"
	"net/url"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/store"
	trackerapi "github.com/gaterook/gaterook/backend/internal/trackers"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

type TrackerPreview struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Host     string `json:"host"`
	Account  string `json:"account"`
	Reason   string `json:"reason"`
}

func viewTracker(r *LocalRecord, live []trackerapi.Binding) TrackerPreview {
	t := r.Tracker
	view := TrackerPreview{ID: r.ID, Provider: t.Kind, Reason: "review"}
	if t.Kind == "jira" && publicTenant.MatchString(t.BaseURL) {
		u, _ := url.Parse(t.BaseURL)
		view.Host = u.Host
	} else if t.Kind == "github" && t.BaseURL == "https://api.github.com" {
		view.Host = "github.com"
	}
	if n := len(t.AccountID); n > 1 && upgrade.ID.MatchString(t.AccountID[max(n-4, 1):]) {
		view.Account = "…" + t.AccountID[max(n-4, 1):]
	}
	if slices.ContainsFunc(live, func(b trackerapi.Binding) bool {
		return b.Imported && b.ID == r.ID && b.Host == view.Host && b.Principal == t.AccountID && b.Provider == t.Kind
	}) {
		view.Reason = "linked"
	} else if t.Reason == needsSignIn || r.Activated {
		view.Reason = "sign_in"
	} else if view.Account != "" && view.Host != "" && t.Reason == "" && t.Token != nil {
		view.Reason = "verify"
	}
	return view
}

// Load by authenticated index, not a renderer-controlled storage path.
func trackersFromIndex(db *store.Store, visit func(string, int64, *LocalRecord) error) error {
	var idx LocalIndex
	if _, err := db.Get("migration/local", &idx); err != nil {
		return errTrust
	}
	for _, key := range idx.Keys {
		const prefix = "migration/" + upgrade.Trackers + "/"
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		var row LocalRecord
		n, err := db.Get(key, &row)
		if err != nil || row.Tracker == nil || n != row.Revision || row.Mapping != upgrade.Revision || key != prefix+row.Namespace+"/tracker/"+row.Tracker.ID || !legacyTrackerID.MatchString(row.Tracker.ID) {
			row.clear()
			return errTrust
		}
		err = visit(key, n, &row)
		row.clear()
		if err != nil {
			return err
		}
	}
	return nil
}
func ListTrackers(db *store.Store) ([]TrackerPreview, error) {
	var live []trackerapi.Binding
	if _, e := db.Get("bindings", &live); e != nil {
		return nil, errTrust
	}
	rows := []TrackerPreview{}
	e := trackersFromIndex(db, func(_ string, _ int64, r *LocalRecord) error { rows = append(rows, viewTracker(r, live)); return nil })
	return rows, e
}
func ActivateTracker(ctx context.Context, db *store.Store, id, scope string) error {
	var live []trackerapi.Binding
	n, e := db.Get("bindings", &live)
	if e != nil || !upgrade.ID.MatchString(id) || slices.ContainsFunc(live, func(b trackerapi.Binding) bool { return b.ID == id }) {
		return errTrust
	}
	var key string
	var r LocalRecord
	e = trackersFromIndex(db, func(k string, _ int64, row *LocalRecord) error {
		if row.ID != id {
			return nil
		}
		if key != "" || row.Activated || row.Revision != 1 || viewTracker(row, live).Reason != "verify" {
			return errTrust
		}
		r = *row
		f := *row.Tracker.Token
		f.Value = slices.Clone(f.Value)
		tracker := *row.Tracker
		tracker.Token = &f
		r.Tracker = &tracker
		key = k
		return nil
	})
	defer r.clear()
	if e != nil || key == "" {
		return errTrust
	}
	t := r.Tracker
	f := t.Token
	if f.OwnerKind != "tracker" || f.OwnerID != t.ID || f.Version <= 0 || f.Pointer != "/token" {
		return errTrust
	}
	b := trackerapi.Binding{Account: trackerapi.Account{ID: id, Provider: t.Kind, Host: viewTracker(&r, live).Host}, Imported: true, Principal: t.AccountID, Email: t.Login, Token: string(f.Value)}
	verified, e := trackerapi.VerifyImport(ctx, b, scope)
	if e != nil {
		return e
	}
	// Move the credential to the live slot. Disconnect removes the only
	// remaining local copy and a retry cannot silently restore it.
	clear(f.Value)
	t.Token = nil
	r.Activated = true
	r.Revision++
	return db.Publish(ctx, []store.Change{{Name: key, Expected: r.Revision - 1, Value: r}, {Name: "bindings", Expected: n, Value: append(live, verified)}}, ctx.Err)
}
