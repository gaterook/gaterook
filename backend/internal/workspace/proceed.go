package workspace

import (
	"slices"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// goOn is what the message box sends without words, and what the button of a run says that
// has ended without a result.
const goOn = "Continue"

// proceed lets the agent go on with one press: with a step that it has offered itself, or
// from where it stopped. The page cannot send any other words this way.
func proceed(raw []byte) (command, errand, error) {
	var p struct {
		ID       string
		Revision int64
		Label    string
	}
	if ipc.Decode(raw, &p) != nil || p.ID == "" || p.Label == "" {
		return command{}, nil, invalid
	}
	return command{ID: p.ID, Revision: p.Revision}, func(r *run, now time.Time) (string, []message, error) {
		offered := slices.ContainsFunc(r.offers(), func(step agents.NextStep) bool { return step.Label == p.Label })
		if !offered && (p.Label != goOn || r.finished()) {
			return "", nil, stale
		}
		return p.Label, []message{{Role: "You", Text: p.Label, Time: now}}, nil
	}, nil
}
