package workspace

import (
	"cmp"
	"context"
	"crypto/rand"
	"slices"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

type publication struct {
	ID, Run, Folder, Digest      string
	Expiry                       time.Time
	BindingRevision, RunRevision int64
	Target                       trackers.PullTarget
}

// source is the reviewed commit in the worktree of its run.
type source struct{ directory, scope, branch, commit string }

func (v source) Holds(ctx context.Context, commit string) bool {
	return git.Holds(ctx, v.directory, v.commit, commit)
}
func (v source) Push(ctx context.Context, cli *github.CLI, account string) error {
	settings, env := cli.Credentials(account)
	return git.Push(ctx, v.directory, v.scope, v.commit, v.branch, settings, env)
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
	if r == nil || !r.finished() || len(r.Queued) > 0 {
		return nil, nil, denied
	}
	s.hold(id)
	return st, r, nil
}

// hold keeps turns and other changes away from a run until its release. The
// caller has the lock.
func (s *Service) hold(id string) {
	if s.publishing == nil {
		s.publishing = map[string]bool{}
	}
	s.publishing[id] = true
}
func (s *Service) release(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.publishing, id)
	if s.released != nil {
		close(s.released)
		s.released = nil
	}
}
func (s *Service) pull(ctx context.Context, method string, raw []byte) (any, error) {
	var p struct {
		ID, Folder, Digest, Title, Body, Preview string
		Draft                                    bool
		// Only a preview for a new pull request can choose its destination.
		Base string
		// Update is about the pull request that the run already has, and about no other.
		Update bool
		// Push repeats that the person agreed to send the commit.
		Push bool
	}
	if ipc.Decode(raw, &p) != nil || p.Base != "" && (method != "pull.preview" || p.Update) {
		return nil, invalid
	}
	s.trackersMu.Lock()
	unlock := sync.OnceFunc(s.trackersMu.Unlock)
	defer unlock()
	var bindings []trackers.Binding
	rev, err := s.DB.Get("bindings", &bindings)
	if err != nil {
		return nil, err
	}
	st, r, err := s.reservePull(p.ID)
	if err != nil {
		return nil, err
	}
	defer s.release(p.ID)
	r.back(ctx)
	set, err := inspectSet(ctx, st, r, p.Folder)
	if err != nil {
		return nil, err
	}
	row := set.rows[set.selected]
	g := row.grant
	if row.Removed || row.Direct || row.Dirty || !row.Changed || set.diff.Truncated || set.diff.Digest != p.Digest {
		return nil, stale
	}
	scope, err := git.GitHubScope(ctx, g.Root)
	if err != nil {
		return nil, denied
	}
	from := source{g.Directory, scope, row.Branch, row.Head}
	if method == "pull.preview" {
		target := trackers.PullTarget{Scope: scope, Base: cmp.Or(p.Base, row.Base), Head: row.Branch, HeadSHA: row.Head, Title: p.Title, Body: p.Body, Draft: p.Draft, Before: []string{row.base}}
		// Earlier commits still count from the reviewed work's starting point,
		// even when GitHub will compare it with a different branch.
		if commit := git.Fetched(ctx, g.Root, row.Base); commit != "" {
			target.Before = append(target.Before, commit)
		}
		if p.Update {
			// The page cannot choose the number. It comes from the run's own record.
			if target.Number = row.Pull; target.Number <= 0 {
				return nil, denied
			}
		}
		v, e := trackers.PreviewPull(ctx, bindings, target, from)
		if e != nil {
			return nil, e
		}
		if !v.Push {
			s.recordPull(r.ID, row.ID, v.Number)
		}
		// GitHub can lack work that the review starts from, as when nobody has
		// pushed an earlier merge. The person has to know that it goes along. Where
		// nothing tells how much that is, everything counts.
		if v.Number == 0 || v.Push {
			if v.Earlier, e = git.Missing(ctx, g.Directory, row.base, v.Shared, v.BaseSHA); e != nil {
				return nil, e
			}
		}
		id := rand.Text()
		s.pending = publication{ID: id, Run: r.ID, Folder: row.ID, Digest: set.diff.Digest, Expiry: time.Now().Add(2 * time.Minute), BindingRevision: rev, RunRevision: r.Revision, Target: v.PullTarget}
		return map[string]any{"preview": id, "pull": v}, nil
	}
	plan := s.pending
	if method != "pull.create" || plan.ID == "" || plan.ID != p.Preview || plan.Run != r.ID || plan.Folder != row.ID || plan.Digest != p.Digest || plan.BindingRevision != rev || plan.RunRevision != r.Revision || plan.Target.Scope != scope || plan.Target.HeadSHA != row.Head || plan.Target.Head != row.Branch || time.Now().After(plan.Expiry) {
		return nil, stale
	}
	// The digest binds the checkout's original base. CreatePull checks the
	// destination and its commit on GitHub against the confirmed preview.
	fresh, _, err := s.read()
	if err != nil || fresh.find(r.ID) == nil || fresh.find(r.ID).Revision != r.Revision {
		return nil, stale
	}
	if plan.Target.Push && !p.Push {
		return nil, denied
	}
	s.pending = publication{}
	if plan.Target.Push {
		// Only an account of the GitHub CLI pushes, and the settings do not keep it.
		// So reading tasks does not wait until a large branch is on GitHub.
		unlock()
	}
	opened, err := trackers.CreatePull(ctx, bindings, plan.Target, from)
	if err != nil {
		return nil, err
	}
	s.recordPull(r.ID, row.ID, opened.Number)
	return opened, nil
}

// recordPull keeps the number, so that the run still knows its pull request
// after a restart. GitHub has the pull request either way, and creating it again
// finds the same one, so a failure to keep the number changes no result.
func (s *Service) recordPull(id, folder string, number int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil || number <= 0 {
		return
	}
	r := st.find(id)
	if r == nil {
		return
	}
	i := slices.IndexFunc(r.Checkouts, func(c checkout) bool { return c.ID == folder })
	if i < 0 || r.Checkouts[i].Pull == number {
		return
	}
	r.Checkouts[i].Pull = number
	_ = s.DB.Put("state", n, st)
}

// openedPull shows or changes the pull request that a run opened. The page names
// only the run and the folder: the number comes from the run's own record and
// the repository from its checkout.
func (s *Service) openedPull(ctx context.Context, method string, raw []byte) (any, error) {
	var p struct {
		ID, Folder, HeadSHA, Base, Method string
		Number                            int
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	act := trackers.ReadPull
	switch method {
	case "pull.merge":
		act = trackers.MergePull
	case "pull.draft":
		act = trackers.DraftPull
	}
	reading := method == "pull.read"
	st, r, err := s.pullRun(p.ID, reading)
	if err != nil {
		return nil, err
	}
	if !reading {
		defer s.release(p.ID)
	}
	v, away, ok := r.repository(p.Folder)
	c, g := v.Checkout, v.Grant
	if !ok || away && !reading || c.Pull <= 0 {
		return nil, denied
	}
	if g.Folder != c.ID || st.Roots[c.ID].Path != g.Root {
		return nil, denied
	}
	if !reading {
		// The person acts on the reviewed commit, so the folder must hold exactly that.
		r.back(ctx)
		set, err := inspectSet(ctx, st, r, c.ID)
		if err != nil {
			return nil, err
		}
		if row := set.rows[set.selected]; row.Dirty || row.Head != p.HeadSHA || c.Pull != p.Number {
			return nil, stale
		}
	}
	scope, err := git.GitHubScope(ctx, g.Root)
	if err != nil {
		return nil, denied
	}
	bindings, rev, err := s.pullBindings(!reading)
	if err != nil {
		return nil, err
	}
	if !reading {
		defer s.trackersMu.Unlock()
	}
	ref := trackers.PullRef{Scope: scope, Head: c.Branch, Number: c.Pull, HeadSHA: p.HeadSHA, Base: p.Base, Method: p.Method}
	if reading {
		// The page does not choose the commit that a merge has to contain.
		ref.HeadSHA = git.Tip(ctx, g.Root, c.Branch)
		ref.From = source{g.Root, scope, c.Branch, ref.HeadSHA}
	}
	pull, err := act(ctx, bindings, ref)
	if err != nil {
		return nil, err
	}
	if now, err := s.DB.Get("bindings", &bindings); reading && (err != nil || now != rev) {
		return nil, stale
	}
	if reading && pull.State == "open" {
		// Somebody can have pushed to the branch, or updated it from its base on GitHub.
		pull.Ahead = git.Lacks(ctx, g.Directory, pull.HeadSHA)
	}
	if pull.Landed != "" {
		s.land(ctx, r.ID, c.ID, pull.Landed, !reading)
	}
	return pull, nil
}

// land keeps the commit of a run that GitHub has merged. The run ends when that
// was the last of its work, unless an agent works on it: then the end of the turn
// decides. GitHub has the merge either way, and the next read finds it again, so a
// failure here changes no result.
func (s *Service) land(ctx context.Context, id, folder, commit string, held bool) {
	keep := func() (*state, *run) {
		s.mu.Lock()
		defer s.mu.Unlock()
		st, n, err := s.read()
		if err != nil {
			return nil, nil
		}
		r := st.find(id)
		if r == nil || !r.land(folder, commit) {
			return nil, nil
		}
		if held {
			r.Updated = time.Now().UTC()
		}
		if s.DB.Put("state", n, st) != nil {
			return nil, nil
		}
		return st, r
	}
	st, r := keep()
	if r == nil || r.Status != "In review" {
		return
	}
	set, err := s.inspect(ctx, st, r, "")
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil || !held && (s.publishing[id] || s.turns[id] != nil) {
		return
	}
	if now := st.find(id); now != nil && now.Revision == r.Revision {
		s.conclude(st, n, now, set)
	}
}

// land notes the commit for a repository that the run has or had, and tells
// whether that is news.
func (r *run) land(folder, commit string) bool {
	var g *grant
	for i, c := range r.Checkouts {
		if c.ID == folder && i < len(r.Grants) {
			g = &r.Grants[i]
		}
	}
	for i := range r.Removed {
		if v := &r.Removed[i]; g == nil && v.Checkout.ID == folder {
			g = &v.Grant
		}
	}
	if g == nil || g.Landed == commit {
		return false
	}
	g.Landed = commit
	return true
}

// pullRun reserves the run for an action. Reading its state needs no
// reservation: it neither waits for a turn nor holds one up.
func (s *Service) pullRun(id string, reading bool) (*state, *run, error) {
	if !reading {
		return s.reservePull(id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, _, err := s.read()
	if err != nil {
		return nil, nil, err
	}
	r := st.find(id)
	if r == nil {
		return nil, nil, denied
	}
	return st, r, nil
}

// pullBindings returns the connected accounts. An action keeps the lock, so that
// no account changes under it. A read releases it and checks afterwards.
func (s *Service) pullBindings(keep bool) ([]trackers.Binding, int64, error) {
	s.trackersMu.Lock()
	var bindings []trackers.Binding
	rev, err := s.DB.Get("bindings", &bindings)
	if err != nil || !keep {
		s.trackersMu.Unlock()
	}
	return bindings, rev, err
}
