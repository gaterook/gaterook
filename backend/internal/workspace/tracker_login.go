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

func isTracker(provider string) bool { return provider == "jira" || provider == "github" }

type authorizeTracker func(ctx context.Context, provider string, another bool) ([]trackers.Binding, error)

// A browser wait must not keep a workspace lock. Any intervening change to
// the destination, including a disconnect, invalidates the pending result.
func (s *Service) trackerSignIn(ctx context.Context, raw json.RawMessage, authorize authorizeTracker) (any, error) {
	// The ID names the connected account that the person signs in to again. Without it, they add one.
	var req struct{ Provider, ID string }
	if ipc.Decode(raw, &req) != nil || !isTracker(req.Provider) {
		return nil, invalid
	}
	provider := req.Provider
	var list []trackers.Binding
	rev, err := s.DB.Get("bindings", &list)
	if err != nil {
		return nil, err
	}
	connected := func(b trackers.Binding) bool { return b.Provider == provider && !b.Pending }
	if req.ID != "" && !slices.ContainsFunc(list, func(b trackers.Binding) bool { return connected(b) && b.ID == req.ID }) {
		return nil, denied
	}
	login, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if login.Err() != nil {
		return nil, login.Err()
	}
	proposals, err := authorize(login, provider, slices.ContainsFunc(list, connected))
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
	merged, err := trackers.MergePending(list, proposals, req.ID)
	if err != nil {
		return nil, err
	}
	return s.pendingAccounts(login, rev, merged, true)
}

// Cancel never revokes a previously connected account, an imported record
// or an unrelated manual-token review.
func (s *Service) cancelTracker(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct{ Provider string }
	if ipc.Decode(raw, &req) != nil || !isTracker(req.Provider) {
		return nil, invalid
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
		return b.Pending && b.Method == "signin" && !b.Imported && b.Provider == req.Provider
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
