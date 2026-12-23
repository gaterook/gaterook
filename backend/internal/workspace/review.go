package workspace

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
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
	// The repository left the run with this work. It can be read, and acting on
	// it waits until the repository is back.
	Removed bool `json:"removed,omitempty"`
	// GitHub has merged the pull request of the run with all of this work.
	Landed bool `json:"landed,omitempty"`
	// An account can open pull requests of this repository on GitHub.
	GitHub bool `json:"github,omitempty"`
	// Merges have all of this work, so nothing is left to do with it.
	Done  bool `json:"done,omitempty"`
	base  string
	grant grant
	diff  git.Diff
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
	// What the rows leave out of the repositories that left the run: work that a
	// merge has, and the names of those whose worktree does not tell, because it is
	// on another branch or has something that cannot be read.
	merged bool
	unread []string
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

// inspect also finds out whether GitHub takes part. Then a merge into a local
// branch is not the end of the work: others get it with a push or a pull request.
func (s *Service) inspect(ctx context.Context, st *state, r *run, folder string) (reviewSet, error) {
	set, err := inspectSet(ctx, st, r, folder)
	if err != nil {
		return set, err
	}
	var bindings []trackers.Binding
	if _, err := s.DB.Get("bindings", &bindings); err != nil {
		return set, err
	}
	// Nobody on the network is asked, so GitHub can still refuse this account.
	signedIn := sync.OnceValue(func() bool { return github.HasAccount(ctx) })
	var jobs sync.WaitGroup
	for i := range set.rows {
		if row := &set.rows[i]; row.Changed && !row.Direct {
			jobs.Go(func() {
				if scope, err := git.GitHubScope(ctx, row.grant.Root); err == nil {
					row.GitHub = slices.ContainsFunc(bindings, func(b trackers.Binding) bool { return b.Publishes(scope) }) || signedIn()
					row.Done = row.arrived(ctx)
				}
			})
		}
	}
	jobs.Wait()
	return set, nil
}

// arrived tells whether merges have all the work of a repository. Without an
// account for GitHub a merge on this computer is as far as it goes.
func (v reviewed) arrived(ctx context.Context) bool {
	if v.Landed || !v.Merged || !v.GitHub {
		return v.Landed || v.Merged
	}
	pushed := git.Fetched(ctx, v.grant.Root, cmp.Or(v.Into, v.Base))
	return git.Holds(ctx, v.grant.Root, pushed, v.Head)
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
	type part struct {
		checkout
		grant  grant
		repo   git.Repository
		diff   git.Diff
		base   string
		merged bool
		err    error
	}
	found := make([]part, 0, len(r.Checkouts)+len(r.Removed))
	for i, c := range r.Checkouts {
		if !st.gives(c, r.Grants[i]) {
			return set, denied
		}
		found = append(found, part{checkout: c, grant: r.Grants[i]})
	}
	// The work in a repository that left the run stays in sight until it is merged.
	// An original folder belongs to the developer alone again.
	for _, v := range r.Removed {
		if !v.Checkout.Direct && st.gives(v.Checkout, v.Grant) {
			found = append(found, part{checkout: v.Checkout, grant: v.Grant})
		}
	}
	// Each repository takes a dozen Git commands, so they are read side by side.
	var jobs sync.WaitGroup
	for i := range found {
		jobs.Go(func() {
			v := &found[i]
			if v.plain() {
				if !v.grant.here(ctx) {
					v.err = stale
				}
				return
			}
			if v.repo, v.err = git.Inspect(ctx, v.grant.Directory); v.err != nil {
				return
			}
			if v.base, v.merged, v.err = v.grant.part(ctx, v.checkout, v.repo); v.err != nil {
				return
			}
			v.diff, v.err = v.repo.Changes(ctx, v.base)
		})
	}
	jobs.Wait()
	hash := sha256.New()
	fmt.Fprintf(hash, "v1/%s/%d\n", r.ID, len(r.Checkouts))
	set.selected = -1
	for i, v := range found {
		c, g, repo, d, base := v.checkout, v.grant, v.repo, v.diff, v.base
		away := i >= len(r.Checkouts)
		// Removed folders without branches are original folders, and are not read.
		if c.plain() {
			if v.err != nil {
				return set, stale
			}
			// Nothing tells what changed there. A check counts until the next turn.
			fmt.Fprintf(hash, "plain/%q/%s/%d\n", c.ID, g.Identity, r.rounds())
			if c.ID == folder {
				set.selected = len(set.rows)
			}
			set.rows = append(set.rows, reviewed{checkout: c, grant: g})
			continue
		}
		if v.err != nil || repo.Branch != c.Branch || g.Identity != "" && repo.Identity() != g.Identity || c.Direct && repo.Head != g.BaseSHA {
			if !away {
				return set, stale
			}
			if g.exists() {
				set.unread = append(set.unread, c.Name)
			}
			continue
		}
		landed := g.Landed != "" && g.Landed == repo.Head && !repo.Dirty
		if away && (v.merged || landed || d.Patch == "") {
			set.merged = set.merged || v.merged || landed
			continue
		}
		if !v.merged {
			c.Merged, c.Into = false, ""
		}
		fmt.Fprintf(hash, "%q/%q/%q/%t/%s/%s/%s\n", c.ID, c.Base, c.Branch, c.Direct, g.Identity, base, d.Digest)
		set.incomplete = set.incomplete || d.Truncated
		if c.ID == folder {
			set.selected = len(set.rows)
			set.diff = d
			set.localDigest = d.Digest
		}
		set.rows = append(set.rows, reviewed{checkout: c, Head: repo.Head, Dirty: repo.Dirty, Changed: d.Patch != "", Removed: away, Landed: landed, Done: v.merged || landed, base: base, grant: g, diff: d})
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
	for i, row := range set.rows {
		d := row.diff
		if size := ipc.Size(d.Patch); i != set.selected && d.Patch != "" && size <= room {
			room -= size
			set.others[row.ID] = sign(d, row.ID)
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
	merged := set.merged
	for _, v := range set.rows {
		if v.Changed && !v.Done {
			return "In review"
		}
		merged = merged || v.Done
	}
	if merged && len(set.unread) == 0 {
		return "Merged"
	}
	return "In review"
}

// merged tells whether a merge has taken work of the run already.
func (r *run) merged() bool {
	return slices.ContainsFunc(r.Checkouts, func(c checkout) bool { return c.Merged }) ||
		slices.ContainsFunc(r.Grants, func(g grant) bool { return g.Landed != "" }) ||
		slices.ContainsFunc(r.Removed, func(v removed) bool { return v.Checkout.Merged || v.Grant.Landed != "" })
}

// conclude ends a run in review once merges have all of its work. Somebody can
// have made the last of them on GitHub or in a terminal. A read never takes the
// end back: only new work of the agent or another repository does. The caller has
// the lock and knows that the changes are current.
func (s *Service) conclude(st *state, n int64, r *run, set reviewSet) {
	if r.Status == "In review" && set.status() == "Merged" {
		r.Status = "Merged"
		_ = s.DB.Put("state", n, st)
	}
}

// outcome is the status after a turn. One that changes nothing leaves the work
// merged, as when a person only asks about it.
func (s *Service) outcome(ctx context.Context, id string) string {
	s.mu.Lock()
	st, _, e := s.read()
	s.mu.Unlock()
	if e == nil {
		if r := st.find(id); r != nil && r.merged() {
			if set, e := s.inspect(ctx, st, r, ""); e == nil {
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
	return map[string]any{"diff": set.diff, "others": set.others, "checkouts": set.rows, "unread": set.unread, "folder": row.ID, "head": row.Head, "branch": row.Branch, "dirty": row.Dirty, "saved": saved, "outdated": len(r.Checks) > len(saved)}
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
	s.mu.Lock()
	st, _, r, e := s.reviewable(id, true)
	s.mu.Unlock()
	if e != nil {
		return nil, e
	}
	set, failed := inspect(ctx, st, r, folder)
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, now, e := s.reviewable(id, true)
	switch {
	case e != nil:
		return nil, e
	case now.Revision != r.Revision:
		// The run moved on in the meantime. The page reads it again.
		return nil, busy
	case failed != nil:
		return nil, failed
	}
	s.conclude(st, n, now, set)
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
		return s.readReview(ctx, p.ID, p.Folder, s.inspect)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, r, e := s.reviewable(p.ID, false)
	if e != nil {
		return nil, e
	}
	set, e := s.inspect(ctx, st, r, p.Folder)
	if e != nil {
		return nil, e
	}
	row := &set.rows[set.selected]
	g := row.grant
	if m == "review.commit" || m == "review.execute" {
		if row.Removed || !r.finished() || row.Direct || row.held() || !row.Changed || set.diff.Truncated || p.Digest != set.diff.Digest || len(r.Queued) > 0 {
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
				row.checkout = *c
				row.Done = row.arrived(ctx)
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
