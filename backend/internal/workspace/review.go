package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

type checklist struct {
	Steps    []string  `json:"steps"`
	Revision int64     `json:"revision"`
	Verified bool      `json:"verified"`
	Digest   string    `json:"digest"`
	Actor    string    `json:"actor"`
	Saved    time.Time `json:"saved"`
}

var steps = []string{"revision", "behavior", "regression"}

func validateSteps(ids []string) bool {
	for i, id := range ids {
		if !slices.Contains(steps, id) || slices.Contains(ids[:i], id) {
			return false
		}
	}
	return true
}

type reviewed struct {
	checkout
	Head    string `json:"head"`
	Dirty   bool   `json:"dirty"`
	Changed bool   `json:"changed"`
	base    string
}

type reviewSet struct {
	selected    int
	rows        []reviewed
	diff        git.Diff
	localDigest string
	digest      string
	incomplete  bool
	// others has the patches of the remaining repositories that fit into the
	// same answer, by folder.
	others map[string]git.Diff
}

// answerRoom is how much of an answer all patches of a run may take together.
const answerRoom = 320000

// part finds the work to review: the commit that it starts from, and whether a
// merge covers all of it. The base branch has what was merged into it, so later
// work is reviewed on its own, or from where the agent rewrote that commit.
func (g grant) part(ctx context.Context, c checkout, repo git.Repository) (base string, merged bool, err error) {
	switch {
	case !c.Merged:
		return g.BaseSHA, false, nil
	case g.Merged == "":
		return g.BaseSHA, true, nil
	case repo.Head == g.Merged && !repo.Dirty:
		return g.From, true, nil
	case !git.Holds(ctx, g.Directory, repo.Head, g.BaseSHA):
		return "", false, stale
	case c.held():
		base, err = git.Fork(ctx, g.Directory, repo.Head, g.Merged)
	default:
		base, err = git.Fork(ctx, g.Directory, repo.Head, g.From)
	}
	return base, false, err
}

// A displayed patch authorizes only the selected repository. Both manual
// checklists use the complete ordered set, regardless of the visible tab.
func inspectSet(ctx context.Context, st *state, r *run, folder string) (reviewSet, error) {
	var set reviewSet
	r.normalize()
	if len(r.Grants) == 0 || len(r.Grants) != len(r.Checkouts) {
		return set, denied
	}
	if folder == "" {
		folder = r.Checkouts[0].ID
	}
	for i, c := range r.Checkouts {
		if !st.gives(c, r.Grants[i]) {
			return set, denied
		}
	}
	// Each repository takes a dozen Git commands, so they are read side by side.
	found := make([]struct {
		repo   git.Repository
		diff   git.Diff
		base   string
		merged bool
		err    error
	}, len(r.Grants))
	var jobs sync.WaitGroup
	for i, g := range r.Grants {
		jobs.Go(func() {
			v := &found[i]
			if r.Checkouts[i].plain() {
				if !g.here(ctx) {
					v.err = stale
				}
				return
			}
			if v.repo, v.err = git.Inspect(ctx, g.Directory); v.err != nil {
				return
			}
			if v.base, v.merged, v.err = g.part(ctx, r.Checkouts[i], v.repo); v.err != nil {
				return
			}
			v.diff, v.err = v.repo.Changes(ctx, v.base)
		})
	}
	jobs.Wait()
	hash := sha256.New()
	fmt.Fprintf(hash, "v1/%s/%d\n", r.ID, len(r.Checkouts))
	set.selected = -1
	for i, c := range r.Checkouts {
		g, repo, d := r.Grants[i], found[i].repo, found[i].diff
		if c.plain() {
			if found[i].err != nil {
				return set, stale
			}
			// Nothing tells what changed there. A check counts until the next turn.
			fmt.Fprintf(hash, "plain/%q/%s/%d\n", c.ID, g.Identity, r.rounds())
			set.rows = append(set.rows, reviewed{checkout: c})
			if c.ID == folder {
				set.selected = i
			}
			continue
		}
		if found[i].err != nil || repo.Branch != c.Branch || g.Identity != "" && repo.Identity() != g.Identity || c.Direct && repo.Head != g.BaseSHA {
			return set, stale
		}
		if !found[i].merged {
			c.Merged, c.Into = false, ""
		}
		base := found[i].base
		fmt.Fprintf(hash, "%q/%q/%q/%t/%s/%s/%s\n", c.ID, c.Base, c.Branch, c.Direct, g.Identity, base, d.Digest)
		set.incomplete = set.incomplete || d.Truncated
		set.rows = append(set.rows, reviewed{c, repo.Head, repo.Dirty, d.Patch != "", base})
		if c.ID == folder {
			set.selected = i
			set.diff = d
			set.localDigest = d.Digest
		}
	}
	if set.selected < 0 {
		return set, denied
	}
	set.digest = hex.EncodeToString(hash.Sum(nil))
	sign := func(d git.Diff, folder string) git.Diff {
		token := sha256.Sum256([]byte(fmt.Sprintf("%s/%q/%d", set.digest, folder, r.Revision)))
		d.Digest = hex.EncodeToString(token[:])
		return d
	}
	set.diff = sign(set.diff, folder)
	set.others = map[string]git.Diff{}
	room := answerRoom - ipc.Size(set.diff.Patch)
	for i, c := range r.Checkouts {
		d := found[i].diff
		if size := ipc.Size(d.Patch); i != set.selected && d.Patch != "" && size <= room {
			room -= size
			set.others[c.ID] = sign(d, c.ID)
		}
	}
	return set, nil
}

// rounds counts the turns of a run. Each of them starts with words of the developer.
func (r *run) rounds() (n int) {
	for _, m := range r.Messages {
		if m.Role == "You" {
			n++
		}
	}
	return n
}

// held tells whether the branch that the run started from has the work.
func (c checkout) held() bool {
	return c.Merged && (c.Into == "" || c.Into == c.Base)
}

// finished tells whether the agent is done, so that a person can review its
// work, merge it and publish it. Merged work can still go to other places.
func (r *run) finished() bool {
	return r.Status == "In review" || r.Status == "Merged"
}

// status is that of a finished run. It is merged once merges have all of its work.
func (set reviewSet) status() string {
	merged := false
	for _, v := range set.rows {
		if v.Changed && !v.Merged {
			return "In review"
		}
		merged = merged || v.Merged
	}
	if merged {
		return "Merged"
	}
	return "In review"
}

// outcome is the status after a turn. One that changes nothing leaves the work
// merged, as when a person only asks about it.
func (s *Service) outcome(ctx context.Context, id string) string {
	s.mu.Lock()
	st, _, e := s.read()
	s.mu.Unlock()
	if e == nil {
		r := st.find(id)
		if r != nil && slices.ContainsFunc(r.Checkouts, func(c checkout) bool { return c.Merged }) {
			if set, e := inspectSet(ctx, st, r, ""); e == nil {
				return set.status()
			}
		}
	}
	return "In review"
}

// answer is what the page shows of the changes and of the checks saved for them.
func (set reviewSet) answer(r *run) map[string]any {
	row := set.rows[set.selected]
	saved := map[string]checklist{}
	for _, env := range []string{"Dev", "Production"} {
		if v, ok := r.Checks[env+"/v1/"+set.digest]; ok {
			saved[env] = v
		}
	}
	return map[string]any{"diff": set.diff, "others": set.others, "checkouts": set.rows, "folder": row.ID, "head": row.Head, "branch": row.Branch, "dirty": row.Dirty, "saved": saved, "outdated": len(r.Checks) > len(saved)}
}

// reviewable finds a run that no turn or publication holds. The work so far can
// be read while the agent waits for an answer. Acting on it cannot.
func (s *Service) reviewable(id string, reading bool) (*state, int64, *run, error) {
	st, n, e := s.read()
	if e != nil {
		return nil, 0, nil, e
	}
	r := st.find(id)
	waiting := reading && r != nil && r.Status == "Needs you"
	if s.publishing[id] || s.turns[id] != nil && !waiting {
		return nil, 0, nil, busy
	}
	if r == nil {
		return nil, 0, nil, denied
	}
	return st, n, r, nil
}

// readReview only shows the changes, and that takes seconds in large
// repositories. Nothing else waits for it: each action inspects them again.
func (s *Service) readReview(ctx context.Context, id, folder string, inspect func(context.Context, *state, *run, string) (reviewSet, error)) (any, error) {
	find := func() (*state, *run, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		st, _, r, e := s.reviewable(id, true)
		return st, r, e
	}
	st, r, e := find()
	if e != nil {
		return nil, e
	}
	set, failed := inspect(ctx, st, r, folder)
	_, now, e := find()
	switch {
	case e != nil:
		return nil, e
	case now.Revision != r.Revision:
		// The run moved on in the meantime. The page reads it again.
		return nil, busy
	case failed != nil:
		return nil, failed
	}
	return set.answer(now), nil
}

func (s *Service) review(ctx context.Context, m string, raw []byte) (any, error) {
	var p struct {
		ID, Environment, Digest, Target, Title, Folder string
		Revision                                       int64
		Steps                                          []string
		Verified                                       bool
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	if m == "review.diff" {
		return s.readReview(ctx, p.ID, p.Folder, inspectSet)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, r, e := s.reviewable(p.ID, false)
	if e != nil {
		return nil, e
	}
	set, e := inspectSet(ctx, st, r, p.Folder)
	if e != nil {
		return nil, e
	}
	g, row := r.Grants[set.selected], set.rows[set.selected]
	if m == "review.commit" || m == "review.execute" {
		if !r.finished() || row.Direct || row.held() || !row.Changed || set.diff.Truncated || p.Digest != set.diff.Digest || len(r.Queued) > 0 {
			return nil, stale
		}
		var head string
		if m == "review.commit" {
			if !row.Dirty {
				return nil, stale
			}
			head, e = git.Commit(ctx, g.Directory, row.base, set.localDigest, p.Title)
		} else {
			if row.Dirty {
				return nil, stale
			}
			// Another agent may be editing the original folder.
			if s.reserved(st, r.ID, g.Root) {
				return nil, busy
			}
			head, e = git.Merge(ctx, g.Root, g.Directory, row.base, set.localDigest, p.Target)
			if e == nil {
				c, g := &r.Checkouts[set.selected], &r.Grants[set.selected]
				c.Merged, c.Into = true, p.Target
				g.From, g.Merged = row.base, row.Head
				set.rows[set.selected].Merged = true
			}
		}
		if e != nil {
			return nil, e
		}
		r.Status = set.status()
		r.Revision++
		r.Updated = time.Now().UTC()
		if e = s.DB.Put("state", n, st); e != nil {
			return nil, stale
		}
		return head, nil
	}
	if m == "checklist.save" {
		if set.incomplete || !r.finished() || p.Environment != "Dev" && p.Environment != "Production" || p.Digest != set.diff.Digest || !validateSteps(p.Steps) || p.Verified != (len(p.Steps) == len(steps)) {
			return nil, invalid
		}
		key := p.Environment + "/v1/" + set.digest
		if r.Checks[key].Revision != p.Revision {
			return nil, stale
		}
		if r.Checks == nil {
			r.Checks = map[string]checklist{}
		}
		r.Checks[key] = checklist{p.Steps, p.Revision + 1, p.Verified, set.digest, "local", time.Now().UTC()}
		if e = s.DB.Put("state", n, st); e != nil {
			return nil, e
		}
	}
	return set.answer(r), nil
}
