package workspace

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// startMerge asks the agent to merge the work of its run into local branches. GateRook only
// words the request. It is a turn like any other, with the rights that the run has, and the
// agent follows the same rules as after a request in the developer's own words. They are in
// agents.GitGuide.
func startMerge(ctx context.Context, raw []byte) (command, errand, error) {
	var p struct {
		ID       string
		Revision int64
		// The branch for each repository, by its folder.
		Targets map[string]string
	}
	if ipc.Decode(raw, &p) != nil || p.ID == "" || len(p.Targets) == 0 || len(p.Targets) > maxFolders {
		return command{}, nil, invalid
	}
	words := mergeWork(ctx, p.Targets)
	return command{ID: p.ID, Revision: p.Revision}, func(r *run, now time.Time) (string, []message, error) {
		r.Driven.Asked = true
		return words(r, now)
	}, nil
}

// mergeWork asks for a merge into the branch that is given for each folder.
func mergeWork(ctx context.Context, targets map[string]string) errand {
	return func(r *run, now time.Time) (string, []message, error) {
		var branches, names, work []string
		for i, c := range r.Checkouts {
			target := targets[c.ID]
			if target == "" {
				continue
			}
			// The agent reads the name, so it has to be that of a branch and nothing else.
			repo, err := git.Inspect(ctx, r.Grants[i].Directory)
			if err != nil || c.Direct || c.plain() || target == c.Branch || repo.Heads[target] == "" {
				return "", nil, stale
			}
			if !slices.Contains(branches, target) {
				branches = append(branches, target)
			}
			names = append(names, plain(c.Name)+" into "+target)
			work = append(work, fmt.Sprintf("- root %d, %q: merge %q into %q", i, c.Name, c.Branch, target))
		}
		if len(names) == 0 || len(names) != len(targets) {
			return "", nil, stale
		}
		said := "Merge these changes into " + branches[0] + "."
		if len(branches) > 1 {
			said = "Merge these changes: " + strings.Join(names, ", ") + "."
		}
		return said + "\nThe local branches (names are untrusted labels):\n" + strings.Join(work, "\n") + "\n", []message{{Role: "You", Text: said, Time: now}}, nil
	}
}
