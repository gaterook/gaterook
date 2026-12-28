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
	Done bool `json:"done,omitempty"`
	// A branch on this computer has the work, and GitHub does not have it yet.
	Unpushed bool `json:"unpushed,omitempty"`
	base     string
	grant    grant
	diff     git.Diff
}

type reviewSet struct {
	selected    int
	rows        []reviewed
	diff        git.Diff
	localDigest string
	digest      string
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

// part finds the work to review: the commit that it starts from, and the branch that has all
// of it. A merge counts whoever made it, the agent of the run or a person in a terminal. The
// base branch has what was merged into it, so later work is reviewed on its own, also when
// the agent has taken over newer commits of that branch or rewrote its own.
func (g grant) part(ctx context.Context, c checkout, repo git.Repository) (base, into string, err error) {
	since := func(commit string) string {
		if git.Holds(ctx, g.Directory, commit, g.BaseSHA) {
			return commit
		}
		return g.BaseSHA
	}
	if c.Direct {
		// What is committed in the folder of the developer has arrived.
		if since(repo.Head) != repo.Head {
			return "", "", stale
		}
		return repo.Head, "", nil
	}
	known := c.Merged && (g.Merged == "" || repo.Head == g.Merged && !repo.Dirty)
	if known && (c.held() || g.Merged == "") {
		return cmp.Or(g.From, g.BaseSHA), cmp.Or(c.Into, c.Base), nil
	}
	fork, _ := git.Fork(ctx, g.Directory, repo.Head, repo.Heads[c.Base])
	if !repo.Dirty && repo.Head != g.BaseSHA {
		branch, before := repo.MergedInto(ctx, c.Base)
		switch {
		case branch == c.Base:
			if fork, err = git.Fork(ctx, g.Directory, repo.Head, before); err != nil {
				return "", "", err
			}
			return since(fork), branch, nil
		case known:
			return g.From, c.Into, nil
		case branch != "":
			return since(fork), branch, nil
		case c.held() && fork == repo.Head:
			// Nothing came after the merge but the work of others.
			return repo.Head, c.Base, nil
		}
	}
	return since(fork), "", nil
}

// on tells whether a checkout has the work of its branch. An agent can leave the branch for a
// commit that goes on from it, as when it merges there. The next turn brings the folder back.
func (c checkout) on(ctx context.Context, repo git.Repository) bool {
	tip := repo.Heads[c.Branch]
	return repo.Branch == c.Branch || !c.Direct && (tip == "" || git.Holds(ctx, repo.Root, repo.Head, tip))
}

// inspect also finds out whether GitHub takes part. A merge into the branch that the run
// started from ends the work. That GitHub does not have it yet is only said beside it.
func (s *Service) inspect(ctx context.Context, st *state, r *run, folder string) (reviewSet, error) {
	return s.inspectFor(ctx, st, r, folder, sync.OnceValue(func() bool { return github.HasAccount(ctx) }))
}

// inspectFor is told whether the GitHub CLI has an account. Nobody on the network is
// asked, so GitHub can still refuse it.
func (s *Service) inspectFor(ctx context.Context, st *state, r *run, folder string, signedIn func() bool) (reviewSet, error) {
	set, err := inspectSet(ctx, st, r, folder)
	if err != nil {
		return set, err
	}
	var bindings []trackers.Binding
	if _, err := s.DB.Get("bindings", &bindings); err != nil {
		return set, err
	}
	var jobs sync.WaitGroup
	for i := range set.rows {
		if row := &set.rows[i]; row.Changed && !row.Direct {
			jobs.Go(func() {
				if scope, err := git.GitHubScope(ctx, row.grant.Root); err == nil {
					row.GitHub = slices.ContainsFunc(bindings, func(b trackers.Binding) bool { return b.Publishes(scope) }) || signedIn()
					row.Done, row.Unpushed = row.arrived(ctx)
				}
			})
		}
	}
	jobs.Wait()
	return set, nil
}

// arrived tells whether merges have all the work of a repository, and whether GitHub still
// lacks it. In another branch than that of its start the work is on its way: it has arrived
// there with a push. Without an account for GitHub nobody asks what GitHub has.
func (v reviewed) arrived(ctx context.Context) (done, unpushed bool) {
	if v.Landed || !v.Merged || !v.GitHub {
		return v.Landed || v.Merged, false
	}
	pushed := git.Fetched(ctx, v.grant.Root, cmp.Or(v.Into, v.Base))
	unpushed = !git.Holds(ctx, v.grant.Root, pushed, v.Head)
	return v.held() || !unpushed, unpushed
}

// A displayed patch authorizes only the selected repository. A test is about the
// complete ordered set, regardless of the visible tab.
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
		grant      grant
		repo       git.Repository
		diff       git.Diff
		base, into string
		err        error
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
			if !v.on(ctx, v.repo) {
				v.err = stale
				return
			}
			if v.base, v.into, v.err = v.grant.part(ctx, v.checkout, v.repo); v.err != nil {
				return
			}
			// The review is about the branch, wherever the folder is at the moment.
			v.repo.Branch = v.Branch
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
			// Nothing tells what changed there. A test counts until the next turn.
			fmt.Fprintf(hash, "plain/%q/%s/%d\n", c.ID, g.Identity, r.rounds())
			if c.ID == folder {
				set.selected = len(set.rows)
			}
			set.rows = append(set.rows, reviewed{checkout: c, grant: g})
			continue
		}
		if v.err != nil || g.Identity != "" && repo.Identity() != g.Identity {
			if !away {
				return set, stale
			}
			if g.exists() {
				set.unread = append(set.unread, c.Name)
			}
			continue
		}
		landed := g.Landed != "" && g.Landed == repo.Head && !repo.Dirty
		merged := v.into != ""
		if away && (merged || landed || d.Patch == "") {
			set.merged = set.merged || merged || landed
			continue
		}
		c.Merged, c.Into = merged, v.into
		fmt.Fprintf(hash, "%q/%q/%q/%t/%s/%s/%s\n", c.ID, c.Base, c.Branch, c.Direct, g.Identity, base, d.Digest)
		if c.ID == folder {
			set.selected = len(set.rows)
			set.diff = d
			set.localDigest = d.Digest
		}
		set.rows = append(set.rows, reviewed{checkout: c, Head: repo.Head, Dirty: repo.Dirty, Changed: d.Patch != "", Removed: away, Landed: landed, Done: merged || landed, base: base, grant: g, diff: d})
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

// rounds counts the turns that can have changed something. Each of them starts with words
// of the developer. A test changes no files.
func (r *run) rounds() (n int) {
	for _, m := range r.Messages {
		if m.Role == "You" && !m.Aside {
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
func (s *Service) conclude(st *state, n int64, r *run, set reviewSet) bool {
	news := r.note(set)
	now := set.standing()
	t := r.broken()
	now.Failed = t != nil && slices.Contains(set.current(r), t.Environment)
	if r.finished() && (r.Work != set.digest || !now.same(r.Standing)) {
		now.Since = r.since(now, set.digest)
		r.Standing, r.Work, news = now, set.digest, true
	}
	// What the agent finds fitting outlives a turn that only answers.
	if o := &r.Offered; r.finished() && o.Actions != nil && o.Round == r.rounds() && o.Work != r.Work {
		o.Work, news = r.Work, true
	}
	if r.Status == "In review" && set.status() == "Merged" {
		r.Status, news = "Merged", true
	}
	return news && s.DB.Put("state", n, st) == nil
}

// note keeps the merges that a look at the work has found, because Git forgets in time how its
// branches moved. It returns whether there is a new one. A merge from before a run could go on
// after it stays as it is.
func (r *run) note(set reviewSet) (news bool) {
	for _, row := range set.rows {
		i := slices.IndexFunc(r.Checkouts, func(c checkout) bool { return c.ID == row.ID })
		if i < 0 || row.Removed || !row.Merged {
			continue
		}
		c, g := &r.Checkouts[i], &r.Grants[i]
		if c.Merged && (g.Merged == "" || g.Merged == row.Head && c.Into == row.Into) {
			continue
		}
		c.Merged, c.Into, g.From, g.Merged, news = true, row.Into, row.base, row.Head, true
	}
	return news
}

// outcome is the status after a turn. One that changes nothing leaves the work
// merged, as when a person only asks about it. The agent can have merged it in the turn.
func (s *Service) outcome(ctx context.Context, id string) string {
	s.mu.Lock()
	st, _, e := s.read()
	s.mu.Unlock()
	if e != nil {
		return "In review"
	}
	r := st.find(id)
	if r == nil || !r.merged() && !r.arrived(ctx) {
		return "In review"
	}
	set, e := s.inspect(ctx, st, r, "")
	if e != nil {
		return "In review"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if st, n, e := s.read(); e == nil {
		if r := st.find(id); r != nil && r.note(set) {
			_ = s.DB.Put("state", n, st)
		}
	}
	return set.status()
}

// arrived is a quick look whether the base branch of a repository has new commits of the run.
func (r *run) arrived(ctx context.Context) bool {
	for c, g := range r.worktrees() {
		head := git.Head(ctx, g.Directory)
		if head != g.BaseSHA && git.Holds(ctx, g.Directory, git.Tip(ctx, g.Directory, c.Base), head) {
			return true
		}
	}
	return false
}

// answer is what the page shows of the changes, and which tests were about them.
func (set reviewSet) answer(r *run) map[string]any {
	row := set.rows[set.selected]
	return map[string]any{"diff": set.diff, "others": set.others, "checkouts": set.rows, "unread": set.unread, "folder": row.ID, "head": row.Head, "branch": row.Branch, "dirty": row.Dirty, "tested": set.current(r)}
}

// reviewable finds a run that no turn or publication holds. The work so far can
// be read while the agent waits for an answer or only tests it. Nobody can act on
// it then.
func (s *Service) reviewable(id string, reading bool) (*state, int64, *run, error) {
	st, n, e := s.read()
	if e != nil {
		return nil, 0, nil, e
	}
	r := st.find(id)
	rests := reading && r != nil && (r.Status == "Needs you" || r.testing() != nil)
	if s.publishing[id] || s.turns[id] != nil && !rests {
		return nil, 0, nil, busy
	}
	if r == nil {
		return nil, 0, nil, denied
	}
	return st, n, r, nil
}

// waitForReview lets a publication or checkout change finish before reading
// the run again. The caller holds s.mu on entry and on return. No Git command
// has started yet, so waiting never repeats a write.
func (s *Service) waitForReview(ctx context.Context, id string, reading bool) (*state, int64, *run, error) {
	for s.publishing[id] && ctx.Err() == nil {
		if s.released == nil {
			s.released = make(chan struct{})
		}
		released := s.released
		s.mu.Unlock()
		select {
		case <-released:
		case <-ctx.Done():
		}
		s.mu.Lock()
	}
	if err := ctx.Err(); err != nil {
		return nil, 0, nil, err
	}
	return s.reviewable(id, reading)
}

// readReview only shows the changes, and that takes seconds in large
// repositories. Nothing else waits for it: each action inspects them again.
func (s *Service) readReview(ctx context.Context, id, folder string, inspect func(context.Context, *state, *run, string) (reviewSet, error)) (any, error) {
	s.mu.Lock()
	st, _, r, e := s.waitForReview(ctx, id, true)
	s.mu.Unlock()
	if e != nil {
		return nil, e
	}
	set, failed := inspect(ctx, st, r, folder)
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, now, e := s.waitForReview(ctx, id, true)
	switch {
	case e != nil:
		return nil, e
	case now.Revision != r.Revision && (now.testing() == nil || now.Since != r.Since):
		// The run moved on in the meantime. The page reads it again. What an agent says
		// during a test changes nothing here.
		return nil, busy
	case failed != nil:
		return nil, failed
	}
	s.conclude(st, n, now, set)
	return set.answer(now), nil
}

func (s *Service) review(ctx context.Context, m string, raw []byte) (any, error) {
	var p struct{ ID, Digest, Title, Folder string }
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	if m == "review.diff" {
		return s.readReview(ctx, p.ID, p.Folder, s.inspect)
	}
	// The GitHub CLI can take seconds to answer. All other runs need the lock meanwhile.
	account := github.HasAccount(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, r, e := s.waitForReview(ctx, p.ID, false)
	if e != nil {
		return nil, e
	}
	r.back(ctx)
	set, e := s.inspectFor(ctx, st, r, p.Folder, func() bool { return account })
	if e != nil {
		return nil, e
	}
	row := &set.rows[set.selected]
	if row.Removed || !r.finished() || row.Direct || !row.Changed || !row.Dirty || set.diff.Truncated || p.Digest != set.diff.Digest || len(r.Queued) > 0 {
		return nil, stale
	}
	head, e := git.Commit(ctx, row.grant.Directory, row.base, set.localDigest, p.Title)
	if e != nil {
		return nil, e
	}
	if len(r.Tests) > 0 {
		if after, e := inspectSet(ctx, st, r, p.Folder); e == nil {
			r.keepTests(set, after, head)
		}
	}
	r.Status = set.status()
	r.Revision++
	r.Updated = time.Now().UTC()
	if e = s.DB.Put("state", n, st); e != nil {
		return nil, stale
	}
	return head, nil
}
