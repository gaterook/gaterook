package workspace

import (
	"cmp"
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// standing is how the work of a finished run stands. The lists show it, so nobody has
// to open a run to learn whether its work was merged.
type standing struct {
	Files   int `json:"files"`
	Added   int `json:"added"`
	Removed int `json:"removed"`
	// The files or lines are more than were counted.
	Partial bool `json:"partial,omitempty"`
	// Everything is committed, and no merge has it: a merge was begun and did not end.
	Committed bool `json:"committed,omitempty"`
	// GitHub does not have the merged work yet.
	Unpushed bool `json:"unpushed,omitempty"`
	// The branches that have the work, each of them once.
	Into []string `json:"into,omitempty"`
	// Its changes could not be read.
	Unread bool `json:"unread,omitempty"`
	// The last test on Dev was about exactly this work, and it failed.
	Failed bool `json:"failed,omitempty"`
	// When the agent last changed this work, or a merge took it. A ticket that was closed
	// later is closed with this work, and one that was closed earlier is not.
	Since time.Time `json:"since,omitzero"`
}

// standing sums up all repositories of a run.
func (set reviewSet) standing() *standing {
	sum := &standing{Committed: true, Unread: len(set.unread) > 0}
	open := false
	for _, v := range set.rows {
		if v.Done {
			sum.Unpushed = sum.Unpushed || v.Unpushed
			if into := cmp.Or(v.Into, v.Base); into != "" && !strings.Contains("\n"+strings.Join(sum.Into, "\n")+"\n", "\n"+into+"\n") {
				sum.Into = append(sum.Into, into)
			}
			continue
		}
		if !v.Changed {
			continue
		}
		open = true
		sum.Committed = sum.Committed && !v.Dirty && v.Head != v.grant.BaseSHA
		sum.Partial = sum.Partial || v.diff.Truncated
		files, added, removed := counted(v.diff.Patch)
		sum.Files, sum.Added, sum.Removed = sum.Files+files, sum.Added+added, sum.Removed+removed
	}
	sum.Committed = sum.Committed && open
	return sum
}

func (one *standing) same(other *standing) bool {
	if one == nil || other == nil {
		return one == other
	}
	a, b := *one, *other
	into := strings.Join(a.Into, "\n") == strings.Join(b.Into, "\n")
	a.Into, b.Into = nil, nil
	return into && a.Files == b.Files && a.Added == b.Added && a.Removed == b.Removed && a.Partial == b.Partial &&
		a.Committed == b.Committed && a.Unpushed == b.Unpushed && a.Unread == b.Unread && a.Failed == b.Failed
}

// since tells when the work of a run got as it is now. A turn that only answers leaves the work
// alone, so it is no news for the ticket. Nobody knows it for a run from an earlier version until
// its agent changes something.
func (r *run) since(now *standing, work string) time.Time {
	before := r.Standing
	switch {
	case before == nil:
		return r.Updated
	case strings.Join(before.Into, "\n") != strings.Join(now.Into, "\n"):
		return time.Now().UTC()
	case r.Work != "" && r.Work != work:
		return r.Updated
	}
	return before.Since
}

// counted reads the size of a change out of its patch.
func counted(patch string) (files, added, removed int) {
	head := true
	for line := range strings.Lines(patch) {
		switch {
		case strings.HasPrefix(line, "diff --git "):
			files, head = files+1, true
		case strings.HasPrefix(line, "@@"):
			head = false
		case head:
		case line[0] == '+':
			added++
		case line[0] == '-':
			removed++
		}
	}
	return files, added, removed
}

// surveyEvery keeps a window that comes and goes from reading the same folders again.
const surveyEvery = 5 * time.Second

// survey compares every finished run with Git, so the lists are right although nobody
// opened the runs. It reads folders of this computer only, and a run at work is left alone.
// With an ID it looks at that run alone, which has just finished.
func (s *Service) survey(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct{ ID string }
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	s.mu.Lock()
	if p.ID == "" {
		if time.Since(s.surveyed) < surveyEvery {
			s.mu.Unlock()
			return false, nil
		}
		s.surveyed = time.Now()
	}
	st, _, e := s.read()
	var list []string
	if e == nil {
		for _, r := range st.Runs {
			if (p.ID == "" || p.ID == r.ID) && r.finished() && len(r.Grants) > 0 && !s.publishing[r.ID] && s.turns[r.ID] == nil {
				list = append(list, r.ID)
			}
		}
	}
	s.mu.Unlock()
	if e != nil {
		return nil, e
	}
	signedIn := sync.OnceValue(func() bool { return github.HasAccount(ctx) })
	var jobs sync.WaitGroup
	var mu sync.Mutex
	changed := false
	// A few at a time. Each run takes several Git commands.
	room := make(chan struct{}, 4)
	for _, id := range list {
		jobs.Go(func() {
			room <- struct{}{}
			defer func() { <-room }()
			if ctx.Err() == nil && s.compare(ctx, id, signedIn) {
				mu.Lock()
				changed = true
				mu.Unlock()
			}
		})
	}
	jobs.Wait()
	return changed, ctx.Err()
}

// compare brings one finished run up to date and tells whether that changed it.
func (s *Service) compare(ctx context.Context, id string, signedIn func() bool) bool {
	s.mu.Lock()
	st, _, e := s.read()
	s.mu.Unlock()
	if e != nil {
		return false
	}
	r := st.find(id)
	if r == nil {
		return false
	}
	set, failed := s.inspectFor(ctx, st, r, "", signedIn)
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, e := s.read()
	if e != nil || ctx.Err() != nil || s.publishing[id] || s.turns[id] != nil {
		return false
	}
	now := st.find(id)
	if now == nil || now.Revision != r.Revision || !now.finished() {
		return false
	}
	if failed != nil {
		// Merged work stays merged, also when its folder is gone by now.
		if now.Status == "Merged" || now.Standing != nil && now.Standing.Unread {
			return false
		}
		lost := &standing{Unread: true}
		if now.Standing != nil {
			lost.Since = now.Standing.Since
		}
		now.Standing = lost
		return s.DB.Put("state", n, st) == nil
	}
	return s.conclude(st, n, now, set)
}
