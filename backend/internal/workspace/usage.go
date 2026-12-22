package workspace

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// counts splits the reported tokens. Input includes cache reads and writes.
type counts struct {
	Input       int64  `json:"input"`
	Output      int64  `json:"output"`
	CacheReads  int64  `json:"cacheReads"`
	CacheWrites *int64 `json:"cacheWrites,omitempty"`
}

// cost is what a run was charged for, in millionths of a US dollar.
type cost struct {
	Micros    int64 `json:"micros"`
	Estimated bool  `json:"estimated,omitempty"`
	// Partial is true while some of the reported tokens have no price.
	Partial bool `json:"partial,omitempty"`
}

// usage is the last context reading that the agent reported for this model.
type usage struct {
	ContextLeft int64 `json:"contextLeft"`
	ContextSize int64 `json:"contextSize"`
}

// reading is the last report of a model that the developer has left since.
type reading struct {
	Model string `json:"model"`
	Usage *usage `json:"usage,omitempty"`
}

// spent is what a run used up to some moment.
type spent struct {
	tokens int64
	counts *counts
	cost   *cost
}

func (r *run) spent() spent { return spent{r.Tokens, r.Counts, r.Cost} }

// plus adds one turn. The split and the price of the sum say when a part of it
// has none.
func (s spent) plus(turn spent) spent {
	sum := spent{tokens: s.tokens + turn.tokens}
	switch {
	case s.tokens == 0:
		sum.counts = turn.counts
	case s.counts != nil && turn.counts != nil:
		sum.counts = &counts{Input: s.counts.Input + turn.counts.Input, Output: s.counts.Output + turn.counts.Output, CacheReads: s.counts.CacheReads + turn.counts.CacheReads}
		if s.counts.CacheWrites != nil && turn.counts.CacheWrites != nil {
			writes := *s.counts.CacheWrites + *turn.counts.CacheWrites
			sum.counts.CacheWrites = &writes
		}
	}
	switch {
	case s.cost != nil && turn.cost != nil:
		sum.cost = &cost{s.cost.Micros + turn.cost.Micros, s.cost.Estimated || turn.cost.Estimated, s.cost.Partial}
	case s.cost != nil:
		sum.cost = &cost{s.cost.Micros, s.cost.Estimated, true}
	case turn.cost != nil:
		sum.cost = &cost{turn.cost.Micros, turn.cost.Estimated, s.tokens > 0}
	}
	return sum
}

// use applies a report of the agent. The reports of one turn replace each other
// on top of what the run used before it, so a repeated one is never counted
// twice. Any other report covers the whole conversation.
func (r *run) use(ev agents.Event, before spent) {
	if !ev.Sensible() {
		return
	}
	r.Previous = nil
	size := ev.ContextWindow
	if size == 0 && r.Usage != nil {
		// During a turn Claude Code names only the part that is in use.
		size = r.Usage.ContextSize
	}
	if ev.ContextUsed > 0 && ev.ContextUsed <= size {
		r.Usage = &usage{size - ev.ContextUsed, size}
	}
	report := spent{tokens: ev.TotalTokens}
	if ev.InputTokens > 0 || ev.OutputTokens > 0 {
		report.counts = &counts{ev.InputTokens, ev.OutputTokens, ev.CachedTokens, ev.CacheWrites}
	}
	if ev.Cost != nil {
		report.cost = &cost{Micros: ev.Cost.Micros, Estimated: ev.Cost.Estimated}
	}
	if ev.Turn {
		report = before.plus(report)
	} else {
		if report.tokens == 0 {
			report.tokens, report.counts = r.Tokens, r.Counts
		}
		if report.cost == nil && r.Cost != nil {
			// The price was read before these tokens.
			report.cost = &cost{r.Cost.Micros, r.Cost.Estimated, r.Cost.Partial || report.tokens > r.Tokens}
		}
	}
	r.Tokens, r.Counts, r.Cost = report.tokens, report.counts, report.cost
}

// choose changes the model of the next turn. The last reading belongs to the
// model before it, and counts again only when the developer returns to that one.
func (r *run) choose(model string) {
	if r.Model == model {
		return
	}
	if r.Previous == nil && (r.Tokens > 0 || r.Usage != nil) {
		r.Previous = &reading{r.Model, r.Usage}
	}
	r.Model, r.Usage = model, nil
	if r.Previous != nil && r.Previous.Model == model {
		r.Usage, r.Previous = r.Previous.Usage, nil
	}
}

const (
	// One reading starts the app of the account, so a window that asks often
	// gets the last one. Only a turn that has ended since is worth another.
	usagePause = time.Minute
	// A provider can take some time to price a conversation.
	settled = 10 * time.Minute
	// The usage page looks back a week. Later prices change nothing on it.
	priceAge  = 8 * 24 * time.Hour
	maxPriced = 20
)

type usageReader func(ctx context.Context, id, profile, binding string, sessions []string) (agents.Report, error)

// refreshUsage reads the plan limits of the connected accounts, and the prices
// of recent runs where the provider gives them only afterwards. It works beside
// the runs: a provider that does not answer leaves the last readings. The answer
// says whether it asked anybody.
func (s *Service) refreshUsage(ctx context.Context, raw json.RawMessage, read usageReader) (any, error) {
	var p struct{ ID string }
	if ipc.Decode(raw, &p) != nil || p.ID != "" && !agents.Supported(p.ID) {
		return nil, invalid
	}
	s.mu.Lock()
	st, _, err := s.read()
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	now := time.Now()
	due := map[string][]string{}
	for app, binding := range st.Bindings {
		if p.ID != "" && p.ID != app || !st.Connected[app] || !agents.ReportsUsage(app) {
			continue
		}
		last, runs := s.usageRead[binding], st.unpriced(binding, s.turns, now)
		ended := len(runs) > 0 && runs[0].Updated.After(last)
		if now.Sub(last) < usagePause && !ended {
			continue
		}
		if s.usageRead == nil {
			s.usageRead = make(map[string]time.Time)
		}
		s.usageRead[binding] = now
		sessions := make([]string, len(runs))
		for i, r := range runs {
			sessions[i] = r.Session
		}
		due[app] = sessions
	}
	s.mu.Unlock()
	var work sync.WaitGroup
	for app, sessions := range due {
		work.Go(func() { s.readUsage(ctx, app, st.Bindings[app], sessions, read) })
	}
	work.Wait()
	return len(due) > 0, ctx.Err()
}

// unpriced lists the runs of an account whose price is missing or can still
// change, the latest first.
func (st *state) unpriced(binding string, turns map[string]*turn, now time.Time) []run {
	var runs []run
	for _, r := range st.Runs {
		given := r.Cost != nil && !r.Cost.Partial && r.Priced.IsZero()
		if r.Binding == binding && r.Session != "" && r.Tokens > 0 && !given && turns[r.ID] == nil &&
			now.Sub(r.Updated) < priceAge && r.Priced.Before(r.Updated.Add(settled)) {
			runs = append(runs, r)
		}
	}
	slices.SortFunc(runs, func(a, b run) int { return cmp.Compare(b.Updated.UnixNano(), a.Updated.UnixNano()) })
	return runs[:min(len(runs), maxPriced)]
}

func (s *Service) readUsage(ctx context.Context, app, binding string, sessions []string, read usageReader) {
	began := time.Now()
	report, err := read(ctx, app, agents.ProfileForBinding(s.agentProfile(), binding), binding, sessions)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	// The account may have been disconnected while the provider answered.
	if err != nil || !st.Connected[app] || st.Bindings[app] != binding {
		return
	}
	s.noteLimits(st, app, binding, report.Limits)
	dirty := false
	for i := range st.Runs {
		r := &st.Runs[i]
		price, asked := report.Costs[r.Session]
		if !asked || r.Binding != binding || s.turns[r.ID] != nil || r.Updated.After(began) {
			continue
		}
		// The price is no part of the conversation. Its revision stays, so a
		// message that is being written can still be sent.
		r.Priced = time.Now().UTC()
		if price != nil && (agents.Event{Cost: price}).Sensible() {
			r.Cost = &cost{Micros: price.Micros, Estimated: price.Estimated}
		}
		dirty = true
	}
	if dirty {
		s.DB.Put("state", n, st)
	}
}
