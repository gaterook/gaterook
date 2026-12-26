package git

import (
	"context"
	"strconv"
	"strings"
)

// An agent commits and merges with commands of its own. What is here brings its folder back
// to the branch of the run afterwards, and finds out which branch has the work.

// Return brings a checkout back to a branch that somebody has left, as an agent does when it
// merges on the commit of another one. Commits that go on from the branch join it, and no file
// changes. From any other commit only a clean checkout goes back, and only when a branch or a
// tag keeps that commit. Otherwise everything stays as it is. The result tells where the
// checkout is then.
func (r Repository) Return(ctx context.Context, branch string) (Repository, error) {
	if r.Branch == branch {
		return r, nil
	}
	writers.Lock()
	defer writers.Unlock()
	r, err := Inspect(ctx, r.Root)
	if err != nil || r.Branch == branch {
		return r, err
	}
	dir, tip := answer(ctx, r.Root, "rev-parse", "--absolute-git-dir"), r.Heads[branch]
	joins := tip == "" || Holds(ctx, r.Root, r.Head, tip)
	if dir == "" || unfinished(dir) || checkedOut(ctx, r, branch) || !joins && (r.Dirty || r.loose(ctx)) {
		return r, nil
	}
	if joins {
		if _, err := command(ctx, r.Root, "update-ref", "-m", "GateRook keeps the commits of the run", "refs/heads/"+branch, r.Head, tip); err == nil {
			command(ctx, r.Root, "symbolic-ref", "-m", "GateRook returns to the branch of the run", "HEAD", "refs/heads/"+branch)
		}
	} else if _, err := r.command(ctx, "switch", "--quiet", "--no-guess", branch); err == nil {
		r.fill(ctx, r.Head, tip)
	}
	return Inspect(ctx, r.Root)
}

// loose tells whether nothing but the checkout itself keeps its commit.
func (r Repository) loose(ctx context.Context) bool {
	return r.Branch == "" && answer(ctx, r.Root, "for-each-ref", "--count=1", "--contains", r.Head) == ""
}

// MergedInto finds the local branch that got the commit of a checkout from there, and the
// commit that this branch had before. It looks at base first, and else takes the branch that
// got it last. A branch that was made with the commit took nothing over, and neither did one
// that had it earlier: an agent also updates its own branch with the work of others. The
// branches of runs do not count.
func (r Repository) MergedInto(ctx context.Context, base string) (branch, before string) {
	made := int64(0)
	for _, m := range r.moves(ctx, "HEAD") {
		if m.commit == r.Head {
			made = m.at
		}
	}
	if made == 0 {
		return "", ""
	}
	if Holds(ctx, r.Root, r.Heads[base], r.Head) {
		if had, at := r.received(ctx, base); had != "" && made <= at {
			return base, had
		}
	}
	last := int64(0)
	for name := range strings.Lines(answer(ctx, r.Root, "for-each-ref", "--count=50", "--sort=-committerdate", "--contains", r.Head, "--format=%(refname:strip=2)", "refs/heads/")) {
		if name = strings.TrimSpace(name); name == base || name == r.Branch || strings.HasPrefix(name, "update/") {
			continue
		}
		if had, at := r.received(ctx, name); had != "" && made <= at && last < at {
			branch, before, last = name, had, at
		}
	}
	return branch, before
}

// received tells what a branch had before it got the commit of the checkout, and when that was.
func (r Repository) received(ctx context.Context, branch string) (before string, at int64) {
	later := map[string]bool{r.Head: true}
	for commit := range strings.FieldsSeq(answer(ctx, r.Root, "rev-list", "--ancestry-path", r.Head+".."+r.Heads[branch])) {
		later[commit] = true
	}
	for _, m := range r.moves(ctx, "refs/heads/"+branch) {
		if !later[m.commit] {
			return m.commit, at
		}
		at = m.at
	}
	return "", 0
}

// move is one entry of the list that Git keeps for each branch, and for the HEAD of each checkout.
type move struct {
	commit string
	at     int64
}

// moves lists where a ref has been, the last place first.
func (r Repository) moves(ctx context.Context, ref string) (list []move) {
	for line := range strings.Lines(answer(ctx, r.Root, "log", "--walk-reflogs", "--max-count=5000", "--date=unix", "--format=%H %gd", ref, "--")) {
		commit, place, _ := strings.Cut(strings.TrimSpace(line), " ")
		at, err := strconv.ParseInt(strings.TrimSuffix(place[strings.LastIndexByte(place, '{')+1:], "}"), 10, 64)
		if err == nil {
			list = append(list, move{commit, at})
		}
	}
	return list
}

// Head returns the commit of a checkout, and nothing where there is none.
func Head(ctx context.Context, root string) string { return commitOf(ctx, root, "HEAD") }
