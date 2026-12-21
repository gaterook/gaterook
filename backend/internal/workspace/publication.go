package workspace

import (
	"context"
	"crypto/rand"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

type publication struct {
	ID, Run, Folder, Digest      string
	Expiry                       time.Time
	BindingRevision, RunRevision int64
	Target                       trackers.PullTarget
}

// Reserve the run while contacting GitHub without blocking independent
// sessions, Stop or permission replies behind a network operation.
func (s *Service) reservePull(id string) (*state, *run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.publishing[id] || s.turns[id] != nil {
		return nil, nil, busy
	}
	st, _, err := s.read()
	if err != nil {
		return nil, nil, err
	}
	r := st.find(id)
	if r == nil || r.Status != "In review" || len(r.Queued) > 0 {
		return nil, nil, denied
	}
	if s.publishing == nil {
		s.publishing = map[string]bool{}
	}
	s.publishing[id] = true
	return st, r, nil
}
func (s *Service) releasePull(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.publishing, id)
}
func (s *Service) pull(ctx context.Context, method string, raw []byte) (any, error) {
	var p struct {
		ID, Folder, Digest, Title, Body, Preview string
		Draft                                    bool
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	var bindings []trackers.Binding
	rev, err := s.DB.Get("bindings", &bindings)
	if err != nil {
		return nil, err
	}
	st, r, err := s.reservePull(p.ID)
	if err != nil {
		return nil, err
	}
	defer s.releasePull(p.ID)
	set, err := inspectSet(ctx, st, r, p.Folder)
	if err != nil {
		return nil, err
	}
	g, row := r.Grants[set.selected], set.rows[set.selected]
	if row.Direct || row.Merged || row.Dirty || !row.Changed || set.diff.Truncated || set.diff.Digest != p.Digest {
		return nil, stale
	}
	scope, err := git.GitHubScope(ctx, g.Root)
	if err != nil {
		return nil, denied
	}
	if method == "pull.preview" {
		target := trackers.PullTarget{Scope: scope, Base: row.Base, Head: row.Branch, HeadSHA: row.Head, Title: p.Title, Body: p.Body, Draft: p.Draft}
		v, e := trackers.PreviewPull(ctx, bindings, target)
		if e != nil {
			return nil, e
		}
		id := rand.Text()
		s.pending = publication{ID: id, Run: r.ID, Folder: row.ID, Digest: set.diff.Digest, Expiry: time.Now().Add(2 * time.Minute), BindingRevision: rev, RunRevision: r.Revision, Target: v.PullTarget}
		return map[string]any{"preview": id, "pull": v}, nil
	}
	plan := s.pending
	if method != "pull.create" || plan.ID == "" || plan.ID != p.Preview || plan.Run != r.ID || plan.Folder != row.ID || plan.Digest != p.Digest || plan.BindingRevision != rev || plan.RunRevision != r.Revision || plan.Target.Scope != scope || plan.Target.HeadSHA != row.Head || plan.Target.Base != row.Base || plan.Target.Head != row.Branch || time.Now().After(plan.Expiry) {
		return nil, stale
	}
	fresh, _, err := s.read()
	if err != nil || fresh.find(r.ID) == nil || fresh.find(r.ID).Revision != r.Revision {
		return nil, stale
	}
	s.pending = publication{}
	return trackers.CreatePull(ctx, bindings, plan.Target)
}
