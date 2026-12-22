package workspace

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// A run keeps the subagents of all its turns within these limits.
const (
	maxSubagents     = 100
	maxSubagentBytes = 160 << 10
)

// follow keeps the last report about a subagent. When there are too many, those
// that ended first make room.
func (r *run) follow(a agents.Subagent) {
	a.Steps = slices.Clone(a.Steps)
	for i, step := range a.Steps {
		a.Steps[i] = r.place(step)
	}
	if i := slices.IndexFunc(r.Subagents, func(b agents.Subagent) bool { return b.ID == a.ID }); i >= 0 {
		r.Subagents[i] = a
	} else {
		r.Subagents = append(r.Subagents, a)
	}
	for {
		data, err := json.Marshal(r.Subagents)
		if err == nil && len(r.Subagents) <= maxSubagents && len(data) <= maxSubagentBytes {
			return
		}
		i := max(0, slices.IndexFunc(r.Subagents, func(b agents.Subagent) bool { return b.State != "working" }))
		r.Subagents = slices.Delete(r.Subagents, i, i+1)
	}
}

// endSubagents closes those that went down with their turn.
func (r *run) endSubagents(at time.Time) {
	for i := range r.Subagents {
		if a := &r.Subagents[i]; a.State == "working" {
			a.State, a.Ended = "stopped", at
		}
	}
}

// stopSubagent ends one subagent of the turn in progress. The agent goes on
// without it, and its report about that changes the run.
func (s *Service) stopSubagent(raw []byte) (any, error) {
	var p struct{ ID, Subagent string }
	if ipc.Decode(raw, &p) != nil || p.ID == "" || p.Subagent == "" {
		return nil, invalid
	}
	s.mu.Lock()
	halt := s.halt(p.ID)
	s.mu.Unlock()
	// The app answers in its own time, and reports about its work meanwhile.
	if halt == nil || halt(p.Subagent) != nil {
		return nil, stale
	}
	return true, nil
}

// halt returns what ends a subagent of this run, while there is a way to do it.
func (s *Service) halt(id string) func(string) error {
	if t := s.turns[id]; t != nil && !t.finishing {
		return t.halt
	}
	return nil
}
