package workspace

import (
	"cmp"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// worktree is a folder that was made for a run.
type worktree struct{ Name, Root, Branch, Head, Directory string }

// worktrees lists the folders that were made for a run, also those of repositories
// that have left it. An original folder is none of them.
func (s *Service) worktrees(r *run) []worktree {
	var list []worktree
	add := func(c checkout, g grant) {
		own := filepath.Dir(g.Directory) == filepath.Join(s.Root, "checkouts") && strings.HasPrefix(filepath.Base(g.Directory), r.ID+"-")
		if own && !c.Direct && !c.plain() {
			list = append(list, worktree{c.Name, g.Root, c.Branch, g.BaseSHA, g.Directory})
		}
	}
	for i, g := range r.Grants {
		add(r.Checkouts[i], g)
	}
	for _, v := range r.Removed {
		add(v.Checkout, v.Grant)
	}
	return list
}

// record leads to what an AI app has recorded of a session. Once the session is deleted, there
// can be others with the names of what belongs to it.
type record struct{ Agent, Binding, Session string }

// records lists all the sessions that a run has had. Runs from before Left have the earlier
// ones only where their usage counts.
func (r *run) records() []record {
	all := append(slices.Clone(r.Left), record{r.Agent, r.Binding, r.Session})
	for _, p := range r.Parts {
		all = append(all, record{p.Agent, p.Binding, p.Session})
	}
	if r.Lent != nil {
		all = append(all, record{r.Lent.Choice.Agent, r.Lent.Binding, r.Lent.Session})
	}
	var list []record
	for _, v := range all {
		if v.Session != "" && !slices.Contains(list, v) {
			list = append(list, v)
		}
	}
	return list
}

// loss is work that nothing but a worktree has. There can be more of it than the
// files that are not committed, for example where the folder cannot be read.
type loss struct {
	Name  string `json:"name"`
	Files int    `json:"files"`
	More  bool   `json:"more,omitempty"`
}

func losses(ctx context.Context, list []worktree) []loss {
	found := make([]loss, len(list))
	var jobs sync.WaitGroup
	for i, w := range list {
		jobs.Go(func() {
			v := &found[i]
			v.Name = w.Name
			if _, err := os.Lstat(w.Directory); os.IsNotExist(err) {
				return
			}
			repo, err := git.Inspect(ctx, w.Directory)
			if err == nil {
				v.Files, v.More, err = repo.Unsaved(ctx)
			}
			v.More = v.More || err != nil
		})
	}
	jobs.Wait()
	return slices.DeleteFunc(found, func(v loss) bool { return v.Files == 0 && !v.More })
}

// previewDelete names the work that the developer would lose with a run.
func (s *Service) previewDelete(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct{ ID string }
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	s.mu.Lock()
	st, _, err := s.read()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	r := st.find(p.ID)
	if r == nil {
		return nil, denied
	}
	r.normalize()
	return losses(ctx, s.worktrees(r)), nil
}

// deleteRun takes a run and its conversation out of GateRook for good. The files of its messages,
// its worktrees and the records of the AI apps go with it, and branches with commits stay. Work
// that is on none of them goes only when the developer has seen that it does, which is what
// Unsaved says.
func (s *Service) deleteRun(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		ID       string
		Revision int64
		Unsaved  bool
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	_, r, err := s.holdIdle(p.ID, p.Revision)
	if err != nil {
		return nil, err
	}
	defer s.release(p.ID)
	made := s.worktrees(r)
	if !p.Unsaved && len(losses(ctx, made)) > 0 {
		return nil, stale
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	st.Runs = slices.DeleteFunc(st.Runs, func(r run) bool { return r.ID == p.ID })
	delete(st.Drafts, p.ID)
	st.Discarded = append(st.Discarded, made...)
	recorded := slices.DeleteFunc(r.records(), func(v record) bool {
		return slices.ContainsFunc(st.Runs, func(other run) bool { return slices.Contains(other.records(), v) })
	})
	st.Recorded = append(st.Recorded, recorded...)
	// The files go before the run does. An interrupted deletion can be repeated then, while nothing
	// would lead to the files of a run that is gone already. Ideas that cannot be read show no
	// picture.
	b, _, _ := s.ideas()
	for _, id := range st.unseen(r.pictures(), b) {
		if err := s.dropPicture(id); err != nil {
			return nil, err
		}
	}
	for _, q := range r.Queued {
		if err := s.DB.Drop(queuedRecord(q.ID)); err != nil {
			return nil, err
		}
	}
	if err := s.DB.Put("state", n, st); err != nil {
		return nil, err
	}
	s.burn(st.orphaned(r)...)
	s.sites.drop(p.ID)
	s.computer.drop(p.ID)
	s.jobs.Go(func() { s.sweep(made) })
	s.forget(recorded)
	return true, nil
}

// sweep takes the worktrees of deleted runs off the disk. A large one takes a while,
// so nobody waits for it. What is still there when GateRook ends goes at the next start.
func (s *Service) sweep(list []worktree) {
	for _, w := range list {
		if s.Ctx.Err() != nil {
			return
		}
		if git.Remove(context.WithoutCancel(s.Ctx), w.Root, w.Branch, w.Head, w.Directory) != nil {
			continue
		}
		s.mu.Lock()
		if st, n, err := s.read(); err == nil {
			st.Discarded = slices.DeleteFunc(st.Discarded, func(v worktree) bool { return v.Directory == w.Directory })
			s.DB.Put("state", n, st)
		}
		s.mu.Unlock()
	}
}

// edit changes the state.
func (s *Service) edit(change func(st *state)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return err
	}
	change(st)
	return s.DB.Put("state", n, st)
}

// forgetOthers has the records go that belong to no run. Earlier builds left those of deleted
// runs, of sessions that a run had left, and of ticket drafts. It looks for them before any app
// starts, so it never finds a session that is too new to be in the state.
func (s *Service) forgetOthers(st *state) {
	known := slices.Clone(st.Recorded)
	for i := range st.Runs {
		known = append(known, st.Runs[i].records()...)
	}
	sessions := make([]string, len(known))
	for i, r := range known {
		sessions[i] = r.Session
	}
	all := agents.AllRecords(s.agentProfile())
	s.jobs.Go(func() {
		var list []record
		cleared := true
		for _, r := range all {
			names, err := r.Except(s.Ctx, sessions)
			cleared = cleared && err == nil
			for _, name := range names {
				list = append(list, record{r.Agent, r.Binding, name})
			}
		}
		if s.edit(func(st *state) { st.Recorded, st.Cleared = append(st.Recorded, list...), cleared }) == nil {
			s.forget(list)
		}
	})
}

// clearPictures deletes the pictures that nobody needs any more. Earlier builds left those of
// deleted runs. It lists them before any run starts, so none of them is too new to be in the
// state. What is still there when GateRook ends goes at the next start.
func (s *Service) clearPictures(st *state) {
	parts, err := s.DB.Names(pictureRecords)
	b, _, e := s.ideas()
	if cmp.Or(err, e) != nil {
		return
	}
	ids := make([]string, len(parts))
	for i, part := range parts {
		ids[i], _, _ = strings.Cut(strings.TrimPrefix(part, pictureRecords), "/")
	}
	// The parts of a picture follow each other.
	lost := st.unseen(slices.Compact(ids), b)
	s.jobs.Go(func() {
		for _, id := range lost {
			if s.Ctx.Err() != nil || s.dropPicture(id) != nil {
				return
			}
		}
		s.edit(func(st *state) { st.PicturesCleared = true })
	})
}

// disown writes down a session that no run will ever have. An app records it all the same, and
// GateRook can end before it has deleted that.
func (s *Service) disown(r record) {
	s.edit(func(st *state) { st.Recorded = append(st.Recorded, r) })
}

// forget has the AI apps' records of these sessions taken off the disk. A part of that waits for
// an app that works on another conversation, so nobody waits for it either. What is still there
// when GateRook ends goes at the next start.
func (s *Service) forget(list []record) {
	sessions := map[record][]string{}
	for _, r := range list {
		account := record{Agent: r.Agent, Binding: r.Binding}
		sessions[account] = append(sessions[account], r.Session)
	}
	for account, own := range sessions {
		s.jobs.Go(func() {
			err := agents.Forget(s.Ctx, account.Agent, agents.ProfileForBinding(s.agentProfile(), account.Binding), own, func(names []string) error {
				own = append(own, names...)
				return s.edit(func(st *state) {
					for _, name := range names {
						st.Recorded = append(st.Recorded, record{account.Agent, account.Binding, name})
					}
				})
			})
			if err == nil {
				s.edit(func(st *state) {
					st.Recorded = slices.DeleteFunc(st.Recorded, func(r record) bool {
						return r.Agent == account.Agent && r.Binding == account.Binding && slices.Contains(own, r.Session)
					})
				})
			}
		})
	}
}
