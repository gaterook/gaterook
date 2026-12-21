package migration

import (
	"errors"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

var unavailable = errors.New("UNAVAILABLE")

type Counts struct {
	Inventory     int `json:"inventory"`
	Disabled      int `json:"disabled"`
	NeedsAction   int `json:"needsAction"`
	Blocked       int `json:"blocked"`
	Credentials   int `json:"credentials"`
	AlreadyMapped int `json:"alreadyMapped"`
}
type Status struct {
	Preview
	Imported map[string]Counts `json:"imported,omitempty"`
}

func WithResults(db *store.Store, p Preview) (Status, error) {
	status := Status{p, map[string]Counts{}}
	var idx LocalIndex
	if _, err := db.Get("migration/local", &idx); err != nil {
		return Status{}, err
	}
	var hub upgrade.Receipt
	if n, err := db.Get("migration/services/latest", &hub); err != nil {
		return Status{}, err
	} else if n > 0 {
		idx.Receipts = append(idx.Receipts, hub)
	}
	for _, r := range idx.Receipts {
		name := map[string]string{upgrade.History: "history", upgrade.Trackers: "trackers", upgrade.Services: "services"}[r.Purpose]
		if name == "" {
			return Status{}, errTrust
		}
		status.Imported[name] = Counts{r.Inventory, r.Disabled, r.NeedsAction, r.Blocked, r.Credentials, r.AlreadyMapped}
	}
	return status, nil
}

type Request struct {
	Scope                              string
	Services, Trackers, Accounts, Runs int
}
