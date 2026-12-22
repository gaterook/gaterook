package workspace

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

var moved = errors.New("WORKTREE_CHANGED")

// removed is a repository that the developer took out of a started run. Its
// branch and worktree stay as they are, so that it can come back.
type removed struct {
	Checkout checkout
	Grant    grant
}

// setCheckouts changes the repositories that a started run works in. The desktop
// names the original folders that the developer just opened for direct edits.
//
// An app gets its folders for a whole session. The next message therefore starts
// another session, which reads the conversation so far.
func (s *Service) setCheckouts(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		ID        string
		Revision  int64
		Checkouts []selection
		Confirmed []string
	}
	if ipc.Decode(raw, &p) != nil || len(p.Checkouts) == 0 || len(p.Checkouts) > maxFolders {
		return nil, invalid
	}
	st, r, err := s.holdIdle(p.ID, p.Revision)
	if err != nil {
		return nil, err
	}
	defer s.release(p.ID)
	next, kept, ready, err := s.rearrange(ctx, st, r, p.Checkouts, p.Confirmed)
	if err != nil {
		return nil, err
	}
	// Worktrees of large repositories take seconds. The run waits for them, and
	// everything else goes on.
	if err := next.create(ctx, ready); err != nil {
		return nil, err
	}
	v, err := s.adopt(next, kept)
	if err != nil {
		next.discard(ctx, ready, len(next.Checkouts))
		return nil, err
	}
	// The developer does not wait for what only makes later commands faster.
	s.jobs.Go(func() { next.settle(s.Ctx, ready) })
	return v, nil
}

// adopt gives a run the repositories that were prepared for it.
func (s *Service) adopt(next *run, kept int) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	r := st.find(next.ID)
	if r == nil {
		return nil, stale
	}
	if r.normalize(); !slices.Equal(r.Checkouts, next.Checkouts) {
		// Another agent can have started in an original folder in the meantime.
		if s.shares(st, next, kept) {
			return nil, busy
		}
		r.Checkouts, r.Grants, r.Removed, r.Status = next.Checkouts, next.Grants, next.Removed, next.Status
		r.leave()
		r.Revision++
		r.Since = r.Revision
		if err := s.DB.Put("state", n, st); err != nil {
			return nil, err
		}
	}
	_, accounts := s.accountViews(st)
	return st.view(r, s.turns, accounts), nil
}

// holdIdle finds a run that no turn or publication works on, and keeps both
// away from it until its release.
func (s *Service) holdIdle(id string, revision int64) (*state, *run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, _, err := s.read()
	if err != nil {
		return nil, nil, err
	}
	r := st.find(id)
	switch {
	case r == nil:
		return nil, nil, denied
	case s.publishing[id] || s.turns[id] != nil:
		return nil, nil, busy
	case !r.heard(revision):
		return nil, nil, stale
	}
	r.normalize()
	s.hold(id)
	return st, r, nil
}

// rearrange checks the repositories that a run is to have. First come the ones
// that it keeps, then those that return, which are ready as well, and then the new
// ones, which are checked as at the start of a run. The primary one stays. The base
// and the place of work of those that it has or had are settled.
func (s *Service) rearrange(ctx context.Context, st *state, r *run, rows []selection, confirmed []string) (next *run, kept, ready int, err error) {
	if len(r.Checkouts) == 0 || len(r.Checkouts) != len(r.Grants) || rows[0].ID != r.Checkouts[0].ID {
		return nil, 0, 0, denied
	}
	wanted := map[string]selection{}
	for _, row := range rows {
		wanted[row.ID] = row
	}
	if len(wanted) != len(rows) {
		return nil, 0, 0, denied
	}
	next = &run{summary: summary{ID: r.ID, Status: r.Status}}
	for i, c := range r.Checkouts {
		row, stays := wanted[c.ID]
		if !stays {
			next.Removed = append(next.Removed, removed{c, r.Grants[i]})
			continue
		}
		if !c.settled(row) {
			return nil, 0, 0, denied
		}
		if err := next.add(c, r.Grants[i]); err != nil {
			return nil, 0, 0, err
		}
		delete(wanted, c.ID)
	}
	kept = len(next.Checkouts)
	for _, row := range wanted {
		if row.Direct && !slices.Contains(confirmed, row.ID) {
			return nil, 0, 0, denied
		}
	}
	for _, v := range r.Removed {
		c, g := v.Checkout, v.Grant
		row, returns := wanted[c.ID]
		if !returns {
			next.Removed = append(next.Removed, v)
			continue
		}
		if !c.settled(row) {
			return nil, 0, 0, denied
		}
		if st.intact(ctx, c, g) == nil {
			if err := next.add(c, g); err != nil {
				return nil, 0, 0, err
			}
			delete(wanted, c.ID)
		} else if !c.Direct && st.given(c, g) && g.exists() {
			// Somebody works on something else in this worktree, and the run would
			// lose sight of its own work. Without a worktree, or in an original folder
			// that has moved on, the repository starts from its base again.
			return nil, 0, 0, moved
		}
	}
	ready = len(next.Checkouts)
	// A new repository has no work, so the others tell whether merges have all of it.
	if r.finished() && next.merged() {
		if set, err := inspectSet(ctx, st, next, ""); err == nil {
			next.Status = set.status()
		}
	}
	for _, row := range rows {
		if _, missing := wanted[row.ID]; !missing {
			continue
		}
		if err := s.admit(ctx, st, next, row, "", strings.ToLower(rand.Text()[:8])); err != nil {
			return nil, 0, 0, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shares(st, next, kept) {
		return nil, 0, 0, busy
	}
	return next, kept, ready, nil
}

// settled tells whether a request leaves the base and the place of work alone.
func (c checkout) settled(row selection) bool {
	return row.Base == c.Base && row.Direct == c.Direct
}

// shares tells whether the agent of another run works in an original folder of
// this one, from one of its repositories on.
func (s *Service) shares(st *state, r *run, from int) bool {
	for i, c := range r.Checkouts[from:] {
		if c.Direct && s.reserved(st, r.ID, r.Grants[from+i].Directory) {
			return true
		}
	}
	return false
}

// repository finds a repository that a run has or had.
func (r *run) repository(id string) (v removed, away, ok bool) {
	for i, c := range r.Checkouts {
		if c.ID == id && i < len(r.Grants) {
			return removed{c, r.Grants[i]}, false, true
		}
	}
	i := slices.IndexFunc(r.Removed, func(v removed) bool { return v.Checkout.ID == id })
	if i < 0 {
		return removed{}, false, false
	}
	return r.Removed[i], true, true
}
