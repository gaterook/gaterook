package trackers

import (
	"cmp"
	"slices"
	"time"
)

// What can keep GitHub from merging a pull request.
const (
	waitsChecks    = "checks"    // Required checks still run.
	waitsFailed    = "failed"    // Required checks failed.
	waitsReview    = "review"    // Nobody has approved it yet.
	waitsChanges   = "changes"   // A reviewer wants changes.
	waitsConflicts = "conflicts" // It has conflicts with its base.
	waitsBehind    = "behind"    // It needs the newest commits of its base first.
	waitsRules     = "rules"     // The repository requires something else.
	waitsUnknown   = "unknown"   // GitHub is still finding out.
)

// checkRun is one check of the newest commit, or a status that another service
// reported for it.
type checkRun struct {
	Name, Status, Conclusion string
	StartedAt, CreatedAt     time.Time
	Context, State           string
	IsRequired               bool
	CheckSuite               struct {
		WorkflowRun struct {
			Event    string
			Workflow struct{ Name string }
		}
	}
}

// The REST API says whether GitHub takes a merge. Only this one says why not.
const pullChecks = `query($id: ID!) { node(id: $id) { ... on PullRequest { reviewDecision commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { totalCount nodes {
... on CheckRun { name status conclusion startedAt isRequired(pullRequestId: $id) checkSuite { workflowRun { event workflow { name } } } }
... on StatusContext { context state createdAt isRequired(pullRequestId: $id) }
} } } } } } } } }`

// waits says what GitHub still wants before it takes a merge, and how the checks
// of the commit go. An account that may not read them still learns that GitHub
// does not merge yet.
func (c *client) waits(p pullResponse, v *PullPreview) {
	if v.State != "open" || v.Draft {
		return
	}
	switch p.MergeableState {
	case "dirty":
		v.Waits = []string{waitsConflicts}
	case "behind":
		v.Waits = []string{waitsBehind}
	case "unknown":
		v.Waits = []string{waitsUnknown}
	case "blocked":
		var review string
		review, v.Running, v.Failed = c.checks(p, true)
		if v.Failed > 0 {
			v.Waits = append(v.Waits, waitsFailed)
		}
		if v.Running > 0 {
			v.Waits = append(v.Waits, waitsChecks)
		}
		switch review {
		case "CHANGES_REQUESTED":
			v.Waits = append(v.Waits, waitsChanges)
		case "REVIEW_REQUIRED":
			v.Waits = append(v.Waits, waitsReview)
		}
		if len(v.Waits) == 0 {
			v.Waits = []string{waitsRules}
		}
	case "unstable":
		// GitHub merges in spite of these checks, and the person can want to know.
		_, v.Running, v.Failed = c.checks(p, false)
	}
}

// checks counts the checks of the newest commit that still run and those that
// failed, of all of them or of the ones that a merge requires.
func (c *client) checks(p pullResponse, required bool) (review string, running, failed int) {
	var answer struct {
		Data struct {
			Node struct {
				ReviewDecision string
				Commits        struct {
					Nodes []struct {
						Commit struct {
							OID               string
							StatusCheckRollup struct {
								Contexts struct {
									TotalCount int
									Nodes      []checkRun
								}
							}
						}
					}
				}
			}
		}
	}
	if c.call("POST", "/graphql", map[string]any{"query": pullChecks, "variables": map[string]string{"id": p.NodeID}}, &answer) != nil {
		return "", 0, 0
	}
	pull := answer.Data.Node
	if len(pull.Commits.Nodes) != 1 || pull.Commits.Nodes[0].Commit.OID != p.Head.SHA {
		return pull.ReviewDecision, 0, 0
	}
	contexts := pull.Commits.Nodes[0].Commit.StatusCheckRollup.Contexts
	if contexts.TotalCount > len(contexts.Nodes) {
		// A part of them gives no number to name.
		return pull.ReviewDecision, 0, 0
	}
	for _, run := range latestChecks(contexts.Nodes) {
		if required && !run.IsRequired {
			continue
		}
		switch run.result() {
		case "SUCCESS", "SKIPPED", "NEUTRAL":
		case "ERROR", "FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED", "STARTUP_FAILURE":
			failed++
		default:
			running++
		}
	}
	return pull.ReviewDecision, running, failed
}

func (r checkRun) result() string {
	switch {
	case r.Context != "":
		return r.State
	case r.Status == "COMPLETED":
		return r.Conclusion
	}
	return r.Status
}

// latestChecks leaves out a check that ran again since.
func latestChecks(runs []checkRun) []checkRun {
	type name struct{ context, check, workflow, event string }
	runs = slices.Clone(runs)
	slices.SortStableFunc(runs, func(a, b checkRun) int {
		return cmp.Or(b.StartedAt.Compare(a.StartedAt), b.CreatedAt.Compare(a.CreatedAt))
	})
	seen := map[name]bool{}
	return slices.DeleteFunc(runs, func(r checkRun) bool {
		run := r.CheckSuite.WorkflowRun
		key := name{r.Context, r.Name, run.Workflow.Name, run.Event}
		known := seen[key]
		seen[key] = true
		return known
	})
}
