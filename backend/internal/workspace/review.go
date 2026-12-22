package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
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
}

type reviewSet struct {
	selected    int
	rows        []reviewed
	diff        git.Diff
	localDigest string
	digest      string
	incomplete  bool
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
	hash := sha256.New()
	fmt.Fprintf(hash, "v1/%s/%d\n", r.ID, len(r.Checkouts))
	set.selected = -1
	for i, c := range r.Checkouts {
		g := r.Grants[i]
		if g.Folder != c.ID || st.Roots[c.ID].Path != g.Root || g.Identity != "" && st.Roots[c.ID].Identity != g.Identity {
			return set, denied
		}
		repo, e := git.Inspect(ctx, g.Directory)
		if e != nil || repo.Branch != c.Branch || g.Identity != "" && repo.Identity() != g.Identity || c.Direct && repo.Head != g.BaseSHA {
			return set, stale
		}
		d, e := git.Review(ctx, g.Directory, g.BaseSHA)
		if e != nil {
			return set, stale
		}
		fmt.Fprintf(hash, "%q/%q/%q/%t/%s/%s/%s\n", c.ID, c.Base, c.Branch, c.Direct, g.Identity, g.BaseSHA, d.Digest)
		set.incomplete = set.incomplete || d.Truncated
		set.rows = append(set.rows, reviewed{c, repo.Head, repo.Dirty, d.Patch != ""})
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
	token := sha256.Sum256([]byte(fmt.Sprintf("%s/%q/%d", set.digest, folder, r.Revision)))
	set.diff.Digest = hex.EncodeToString(token[:])
	return set, nil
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
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, e := s.read()
	if e != nil {
		return nil, e
	}
	r := st.find(p.ID)
	// The work so far can be read while the agent waits for an answer. Acting on it cannot.
	reading := m == "review.diff" && r != nil && r.Status == "Needs you"
	if s.publishing[p.ID] || s.turns[p.ID] != nil && !reading {
		return nil, busy
	}
	if r == nil {
		return nil, denied
	}
	set, e := inspectSet(ctx, st, r, p.Folder)
	if e != nil {
		return nil, e
	}
	g, row := r.Grants[set.selected], set.rows[set.selected]
	if m == "review.commit" || m == "review.execute" {
		if r.Status != "In review" || row.Direct || row.Merged || !row.Changed || set.diff.Truncated || p.Digest != set.diff.Digest || len(r.Queued) > 0 {
			return nil, stale
		}
		var head string
		if m == "review.commit" {
			if !row.Dirty {
				return nil, stale
			}
			head, e = git.Commit(ctx, g.Directory, g.BaseSHA, set.localDigest, p.Title)
		} else {
			if row.Dirty {
				return nil, stale
			}
			// Another agent may be editing the original folder.
			if s.reserved(st, r.ID, g.Root) {
				return nil, busy
			}
			head, e = git.Merge(ctx, g.Root, g.Directory, g.BaseSHA, set.localDigest, p.Target)
			if e == nil {
				r.Checkouts[set.selected].Merged = true
				r.Checkouts[set.selected].Into = p.Target
				set.rows[set.selected].Merged = true
				if !slices.ContainsFunc(set.rows, func(v reviewed) bool { return v.Changed && !v.Merged }) {
					r.Status = "Merged"
				}
			}
		}
		if e != nil {
			return nil, e
		}
		r.Revision++
		r.Updated = time.Now().UTC()
		if e = s.DB.Put("state", n, st); e != nil {
			return nil, stale
		}
		return head, nil
	}
	if m == "checklist.save" {
		if set.incomplete || r.Status != "In review" || p.Environment != "Dev" && p.Environment != "Production" || p.Digest != set.diff.Digest || !validateSteps(p.Steps) || p.Verified != (len(p.Steps) == len(steps)) {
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
	saved := map[string]checklist{}
	for _, env := range []string{"Dev", "Production"} {
		if v, ok := r.Checks[env+"/v1/"+set.digest]; ok {
			saved[env] = v
		}
	}
	return map[string]any{"diff": set.diff, "checkouts": set.rows, "folder": row.ID, "head": row.Head, "branch": row.Branch, "dirty": row.Dirty, "saved": saved, "outdated": len(r.Checks) > len(saved)}, nil
}
