package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// All tracker operations serialize refresh and encrypted writeback. Persist
// rotated credentials even if the subsequent issue operation fails.
func (s *Service) refreshTracker(ctx context.Context, list []trackers.Binding, rev int64, id string) (int64, error) {
	changed, err := trackers.Refresh(ctx, list, id)
	if changed {
		if e := s.DB.Put("bindings", rev, list); e != nil {
			return 0, e
		}
		rev++
	}
	return rev, err
}

func trackerProvider(raw json.RawMessage) (string, error) {
	var req struct{ Provider string }
	if ipc.Decode(raw, &req) != nil || (req.Provider != "jira" && req.Provider != "github") {
		return "", invalid
	}
	return req.Provider, nil
}

type authorizeTracker func(context.Context, string) ([]trackers.Binding, error)

// A browser wait must not keep a workspace lock. Any intervening change to
// the destination, including a disconnect, invalidates the pending result.
func (s *Service) trackerSignIn(ctx context.Context, raw json.RawMessage, authorize authorizeTracker) (any, error) {
	provider, err := trackerProvider(raw)
	if err != nil {
		return nil, err
	}
	var list []trackers.Binding
	rev, err := s.DB.Get("bindings", &list)
	if err != nil {
		return nil, err
	}
	login, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if login.Err() != nil {
		return nil, login.Err()
	}
	proposals, err := authorize(login, provider)
	if login.Err() == context.DeadlineExceeded {
		return nil, errors.New("EXPIRED")
	}
	if login.Err() != nil {
		return nil, login.Err()
	}
	if err != nil {
		return nil, err
	}
	if len(proposals) == 0 {
		return nil, denied
	}
	for _, b := range proposals {
		if b.Provider != provider || !b.Pending || b.Imported || b.Method != "signin" {
			return nil, denied
		}
	}
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	if now, e := s.DB.Get("bindings", new([]trackers.Binding)); e != nil || now != rev {
		return nil, stale
	}
	merged, err := trackers.MergePending(list, proposals)
	if err != nil {
		return nil, err
	}
	return s.pendingAccounts(login, rev, merged, true)
}

// Cancel never revokes a previously connected account, an imported record
// or an unrelated manual-token review.
func (s *Service) cancelTracker(ctx context.Context, raw json.RawMessage) (any, error) {
	provider, err := trackerProvider(raw)
	if err != nil {
		return nil, err
	}
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	var list []trackers.Binding
	rev, err := s.DB.Get("bindings", &list)
	if err != nil {
		return nil, err
	}
	n := len(list)
	list = slices.DeleteFunc(list, func(b trackers.Binding) bool {
		return b.Pending && b.Method == "signin" && !b.Imported && b.Provider == provider
	})
	return s.pendingAccounts(ctx, rev, list, len(list) != n)
}

func (s *Service) pendingAccounts(ctx context.Context, rev int64, list []trackers.Binding, changed bool) (any, error) {
	res, err := trackers.Execute(ctx, "integration.status", json.RawMessage("{}"), list)
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if changed {
		if err := s.DB.Put("bindings", rev, list); err != nil {
			return nil, err
		}
	}
	return res.View, nil
}
