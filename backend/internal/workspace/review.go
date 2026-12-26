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

	"github.com/gaterook/gaterook/backend/internal/agents"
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
	// Somebody merged the work without the button of the app. The run learns it here.
	found bool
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

// inspect also finds out whether GitHub takes part. A merge into a branch on this
// computer ends the work. That GitHub does not have it yet is only said beside it.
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
					row.Unpushed = row.waits(ctx)
				}
			})
		}
	}
	jobs.Wait()
	return set, nil
}

// waits tells whether only this computer has the merged work of a repository.
func (v reviewed) waits(ctx context.Context) bool {
	if v.Landed || !v.Merged || !v.GitHub {
		return false
	}
	pushed := git.Fetched(ctx, v.grant.Root, cmp.Or(v.Into, v.Base))
	return !git.Holds(ctx, v.grant.Root, pushed, v.Head)
}

// foundIn tells whether the branch that the run started from has all of its commits,
// although no merge of the app brought them there. The agent or the developer can
// have merged them in a terminal. A run without a commit of its own has nothing to find.
func (g grant) foundIn(ctx context.Context, c checkout, head string) bool {
	return !c.Merged && !c.Direct && head != "" && head != g.BaseSHA &&
		git.Holds(ctx, g.Root, git.Tip(ctx, g.Root, c.Base), head)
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
		grant  grant
		repo   git.Repository
		diff   git.Diff
		base   string
		merged bool
		found  bool
		// The newest commit of a run whose worktree has gone on to another branch.
		moved string
		err   error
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
			if v.repo.Branch != v.checkout.Branch && !v.repo.Dirty {
				// The branch of the run still tells where its work went.
				tip := git.Tip(ctx, v.grant.Root, v.checkout.Branch)
				if v.checkout.held() && tip == v.grant.Merged || v.grant.foundIn(ctx, v.checkout, tip) {
					v.moved, v.merged, v.found = tip, true, !v.checkout.Merged
					return
				}
			}
			if v.base, v.merged, v.err = v.grant.part(ctx, v.checkout, v.repo); v.err != nil {
				return
			}
			if v.diff, v.err = v.repo.Changes(ctx, v.base); v.err == nil && !v.repo.Dirty && v.grant.foundIn(ctx, v.checkout, v.repo.Head) {
				v.merged, v.found = true, true
			}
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
		if v.moved != "" {
			// Its worktree shows other work now, so there are no changes to read here.
			set.merged = true
			if away {
				continue
			}
			c.Merged = true
			fmt.Fprintf(hash, "moved/%q/%q/%s\n", c.ID, c.Branch, v.moved)
			if c.ID == folder {
				set.selected = len(set.rows)
			}
			set.rows = append(set.rows, reviewed{checkout: c, Head: v.moved, Done: true, grant: g, base: g.BaseSHA, found: v.found})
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
		} else if v.found {
			c.Merged, c.Into = true, ""
		}
		fmt.Fprintf(hash, "%q/%q/%q/%t/%s/%s/%s\n", c.ID, c.Base, c.Branch, c.Direct, g.Identity, base, d.Digest)
		if c.ID == folder {
			set.selected = len(set.rows)
			set.diff = d
			set.localDigest = d.Digest
		}
		set.rows = append(set.rows, reviewed{checkout: c, Head: repo.Head, Dirty: repo.Dirty, Changed: d.Patch != "", Removed: away, Landed: landed, Done: v.merged || landed, base: base, grant: g, diff: d, found: v.found})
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
	learned := set.teach(r)
	if now := set.standing(); r.finished() && !now.same(r.Standing) {
		r.Standing, learned = now, true
	}
	if r.Status == "In review" && set.status() == "Merged" {
		r.Status, learned = "Merged", true
	}
	return learned && s.DB.Put("state", n, st) == nil
}

// teach notes the merges that somebody made without the app, as a merge of the app does.
// Later work of the run is then reviewed on its own.
func (set reviewSet) teach(r *run) (learned bool) {
	for _, v := range set.rows {
		i := slices.IndexFunc(r.Checkouts, func(c checkout) bool { return c.ID == v.ID })
		if !v.found || i < 0 || i >= len(r.Grants) || r.Checkouts[i].Merged {
			continue
		}
		r.Checkouts[i].Merged, r.Checkouts[i].Into = true, ""
		r.Grants[i].From, r.Grants[i].Merged = v.base, v.Head
		learned = true
	}
	return learned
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

type reviewRequest struct{ ID, Digest, Target, Title, Folder string }

func (s *Service) review(ctx context.Context, m string, raw []byte) (any, error) {
	var p reviewRequest
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	if m == "review.diff" {
		return s.readReview(ctx, p.ID, p.Folder, s.inspect)
	}
	return s.applyReview(ctx, m, p, nil)
}

// applyReview repeats the review under the lock when the app calls its tool.
// No workspace lock is held while the app starts or thinks.
func (s *Service) applyReview(ctx context.Context, m string, p reviewRequest, owner *run) (any, error) {
	// The GitHub CLI can take seconds to answer. All other runs need the lock meanwhile.
	account := github.HasAccount(ctx)
	s.mu.Lock()
	unlock := sync.OnceFunc(s.mu.Unlock)
	defer unlock()
	st, n, r, e := s.waitForReview(ctx, p.ID, false)
	if e != nil {
		return nil, e
	}
	if owner != nil && (owner.Revision != r.Revision || owner.Agent != r.Agent || owner.Binding != r.Binding || !siteAccount(st, r)) {
		return nil, stale
	}
	set, e := s.inspectFor(ctx, st, r, p.Folder, func() bool { return account })
	if e != nil {
		return nil, e
	}
	row := &set.rows[set.selected]
	g := row.grant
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
		if owner == nil {
			if !agents.Supported(r.Agent) || !siteAccount(st, r) {
				return nil, denied
			}
			unlock()
			return s.mergeWithApp(ctx, r, p)
		}
		// Another run can use the original folder. Git checks the chosen branch
		// and protects local edits when the checkout has to move with it.
		head, e = git.Merge(ctx, g.Root, g.Directory, row.base, set.localDigest, p.Target)
		if e == nil {
			c, g := &r.Checkouts[set.selected], &r.Grants[set.selected]
			c.Merged, c.Into = true, p.Target
			g.From, g.Merged = row.base, row.Head
			row.checkout = *c
			row.Done, row.Unpushed = true, row.waits(ctx)
		}
	}
	if e != nil {
		return nil, e
	}
	if m == "review.commit" && len(r.Tests) > 0 {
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

// mergeWithApp gives a fresh session one action. Only the tool's Git result
// counts, even if the app later loses its connection or claims success in text.
func (s *Service) mergeWithApp(ctx context.Context, r *run, p reviewRequest) (any, error) {
	runApp := s.mergeRunner
	if runApp == nil {
		runApp = agents.Run
	}
	call, stop := context.WithCancel(ctx)
	defer stop()
	var mu sync.Mutex
	var result any
	var failure error
	used := false
	req := agents.Request{
		Agent: r.Agent, Binding: r.Binding, Profile: agents.ProfileForBinding(s.agentProfile(), r.Binding),
		Model: r.Model, Effort: r.Effort,
		Prompt: "I confirmed a local merge of the reviewed commit into the selected branch. Call workspace_merge once with no arguments. Do not push or retry.",
		Merge: func() error {
			mu.Lock()
			defer mu.Unlock()
			if used || call.Err() != nil {
				return denied
			}
			used = true
			result, failure = s.applyReview(ctx, "review.execute", p, r)
			stop()
			return failure
		},
	}
	// ACP apps retain even a one-off session. Use the same cleanup as ticket drafts.
	err := s.askApp(call, req, runApp).err
	mu.Lock()
	defer mu.Unlock()
	stop()
	if used {
		return result, failure
	}
	if err != nil {
		return nil, err
	}
	return nil, denied
}
