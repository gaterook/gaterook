package workspace

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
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

// amount is what was used, and when that was last reported.
type amount struct {
	Tokens  int64     `json:"tokens"`
	Counts  *counts   `json:"counts,omitempty"`
	Cost    *cost     `json:"cost,omitempty"`
	Updated time.Time `json:"updated"`
}

// part is what a run used in one session, before another app or account took
// over. The binding and the session stay in this encrypted record.
type part struct {
	Agent, Binding, Session, Model string
	amount
	// What it had used by the end of each earlier day.
	Past []amount
	// The tokens of its subagents, which a price can leave out.
	Helped int64
	Priced time.Time
}

// share is what one account used in a run, over all of its sessions there.
type share struct {
	Agent   string `json:"agent"`
	Account string `json:"account,omitempty"`
	Model   string `json:"model"`
	amount
	Since []amount `json:"since,omitempty"`
}

// spent is what a run used up to some moment, and the model that goes on.
type spent struct {
	tokens int64
	counts *counts
	cost   *cost
	helped agents.Tokens
	model  string
}

func (r *run) spent() spent   { return spent{r.Tokens, r.Counts, r.Cost, r.Helped, r.Model} }
func (a amount) spent() spent { return spent{tokens: a.Tokens, counts: a.Counts, cost: a.Cost} }

// session is what the present session used. The model is the one that it last
// reported about.
func (r *run) session() part {
	model, at := r.Model, r.Used
	if r.Previous != nil {
		model = r.Previous.Model
	}
	if at.IsZero() {
		at = r.Updated
	}
	return part{r.Agent, r.Binding, r.Session, model, amount{r.Tokens, r.Counts, r.Cost, at}, r.Past, r.Helped.Total, r.Priced}
}

// plus adds one turn. The split and the price of the sum say when a part of it
// has none.
func (s spent) plus(turn spent) spent {
	sum := spent{tokens: s.tokens + turn.tokens}
	switch {
	case s.tokens == 0:
		sum.counts = turn.counts
	case turn.tokens == 0:
		sum.counts = s.counts
	case s.counts != nil && turn.counts != nil:
		sum.counts = &counts{Input: s.counts.Input + turn.counts.Input, Output: s.counts.Output + turn.counts.Output, CacheReads: s.counts.CacheReads + turn.counts.CacheReads}
		if s.counts.CacheWrites != nil && turn.counts.CacheWrites != nil {
			writes := *s.counts.CacheWrites + *turn.counts.CacheWrites
			sum.counts.CacheWrites = &writes
		}
	}
	switch {
	case s.cost != nil && turn.cost != nil:
		sum.cost = &cost{s.cost.Micros + turn.cost.Micros, s.cost.Estimated || turn.cost.Estimated, s.cost.Partial || turn.cost.Partial}
	case s.cost != nil:
		sum.cost = &cost{s.cost.Micros, s.cost.Estimated, s.cost.Partial || turn.tokens > 0}
	case turn.cost != nil:
		sum.cost = &cost{turn.cost.Micros, turn.cost.Estimated, turn.cost.Partial || s.tokens > 0}
	}
	return sum
}

// minus is what came on top of an earlier total. Some providers name one price
// for the whole session. It cannot be split while the earlier total has none.
func (s spent) minus(e spent, whole bool) spent {
	rest := spent{tokens: max(0, s.tokens-e.tokens)}
	if e.tokens == 0 {
		rest.counts = s.counts
	} else if s.counts != nil && e.counts != nil {
		rest.counts = &counts{Input: max(0, s.counts.Input-e.counts.Input), Output: max(0, s.counts.Output-e.counts.Output), CacheReads: max(0, s.counts.CacheReads-e.counts.CacheReads)}
		if s.counts.CacheWrites != nil && e.counts.CacheWrites != nil {
			writes := max(0, *s.counts.CacheWrites-*e.counts.CacheWrites)
			rest.counts.CacheWrites = &writes
		}
	}
	if s.cost != nil && e.cost != nil {
		more, partial := max(0, s.cost.Micros-e.cost.Micros), s.cost.Partial || e.cost.Partial
		if more > 0 || !partial {
			rest.cost = &cost{more, s.cost.Estimated || e.cost.Estimated, partial}
		}
	} else if e.tokens == 0 || !whole {
		rest.cost = s.cost
	}
	return rest
}

// day is the start of the day that a moment belongs to on this computer.
func day(t time.Time) time.Time {
	year, month, date := t.Local().Date()
	return time.Date(year, month, date, 0, 0, 0, 0, time.Local)
}

// since tells what the sessions used from each of the last days on, the longest
// time first. The time of an entry is the last report of its first day. Sessions
// that worked on a single day need no such list.
func since(sessions []part) []amount {
	last := map[time.Time]time.Time{}
	for _, p := range sessions {
		for _, a := range append(slices.Clone(p.Past), p.amount) {
			if at := day(a.Updated); a.Updated.After(last[at]) {
				last[at] = a.Updated
			}
		}
	}
	if len(last) < 2 {
		return nil
	}
	var list []amount
	for _, first := range slices.SortedFunc(maps.Keys(last), time.Time.Compare) {
		if time.Since(first) >= shownAge {
			continue
		}
		var used spent
		for _, p := range sessions {
			if p.Updated.Before(first) {
				continue
			}
			var before amount
			for _, a := range p.Past {
				if a.Updated.Before(first) {
					before = a
				}
			}
			used = used.plus(p.spent().minus(before.spent(), !p.Priced.IsZero()))
		}
		list = append(list, amount{used.tokens, used.counts, used.cost, last[first]})
	}
	return list
}

// use applies a report of the agent. The reports of one turn replace each other
// on top of what the run used before it, so a repeated one is never counted
// twice. Any other report covers the whole conversation.
func (r *run) use(ev agents.Event, before spent) {
	if !ev.Sensible() {
		return
	}
	now := time.Now().UTC()
	if past := r.session(); (r.Tokens > 0 || r.Cost != nil) && past.Updated.Before(day(now)) {
		r.Past = append(r.Past, past.amount)
		// One older total is enough to tell what the shown days began with.
		for len(r.Past) > 1 && now.Sub(day(r.Past[1].Updated)) >= shownAge {
			r.Past = r.Past[1:]
		}
	}
	r.Used = now
	context := &r.Usage
	if r.Model == before.model {
		r.Previous = nil
	} else {
		// The developer has picked another model for the next turn meanwhile.
		if r.Previous == nil || r.Previous.Model != before.model {
			r.Previous = &reading{Model: before.model}
		}
		context = &r.Previous.Usage
	}
	size := ev.ContextWindow
	if size == 0 && *context != nil {
		// During a turn Claude Code names only the part that is in use.
		size = (*context).ContextSize
	}
	if ev.ContextUsed > 0 && ev.ContextUsed <= size {
		*context = &usage{size - ev.ContextUsed, size}
	}
	total := agents.Tokens{Input: ev.InputTokens, Output: ev.OutputTokens, Total: ev.TotalTokens, Cached: ev.CachedTokens, CacheWrites: ev.CacheWrites}
	if !ev.Turn && total.Total > 0 {
		// The next report on the conversation leaves these subagents out again.
		r.Helped = before.helped.Plus(ev.Helped)
		total = before.helped.Plus(total)
	}
	report := spent{tokens: total.Total}
	if total.Input > 0 || total.Output > 0 {
		report.counts = &counts{total.Input, total.Output, total.Cached, total.CacheWrites}
	}
	if ev.Cost != nil {
		report.cost = &cost{ev.Cost.Micros, ev.Cost.Estimated, ev.Cost.Partial}
	} else if r.Agent == "codex" {
		// A model change affects only the new tokens. Repeated reports of
		// this turn all start from the same counts and price.
		model := cmp.Or(ev.UsageModel, before.model)
		if ev.Turn {
			report.cost = report.estimate(r.Agent, model, ev.Helped)
		} else if report.tokens > before.tokens {
			turn := report.minus(before, false)
			turn.cost = turn.estimate(r.Agent, model, ev.Helped)
			report.cost = before.plus(turn).cost
		}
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

// correct repairs earlier usage records. Some apps only reported context
// occupancy, while Codex reported counts that were never priced.
func (r *run) correct() bool {
	n := len(r.Parts)
	r.Parts = slices.DeleteFunc(r.Parts, func(p part) bool { return !agents.ReportsUsage(p.Agent) && p.Tokens > 0 && p.Cost == nil })
	wrong := len(r.Parts) < n
	for i := range r.Parts {
		p := &r.Parts[i]
		if p.backfill(agents.Tokens{}) {
			wrong = true
		}
		if !agents.ReportsUsage(p.Agent) && p.Tokens > 0 {
			p.Tokens, p.Counts, wrong = 0, nil, true
		}
	}
	if p := r.session(); p.backfill(r.Helped) {
		r.Cost, wrong = p.Cost, true
	}
	if !agents.ReportsUsage(r.Agent) && r.Tokens > 0 {
		r.Tokens, r.Counts, wrong = 0, nil, true
	}
	if r.Used.IsZero() && (r.Tokens > 0 || r.Cost != nil) {
		r.Used, wrong = r.Updated, true
	}
	return wrong
}

// leave closes the present session. What it used stays counted for its account.
func (r *run) leave() {
	if r.Session != "" {
		r.Left = append(r.Left, record{r.Agent, r.Binding, r.Session})
	}
	if r.Tokens > 0 || r.Cost != nil {
		r.Parts = append(r.Parts, r.session())
	}
	r.Session, r.Reports, r.Tokens, r.Counts, r.Cost, r.Usage, r.Previous, r.Past = "", false, 0, nil, nil, nil, nil, nil
	r.Helped, r.Used, r.Priced = agents.Tokens{}, time.Time{}, time.Time{}
}

// shares splits what a run used once more than one account may have worked in
// it. The accounts come in the order of their first session.
func (r *run) shares(accounts map[string]string) []share {
	if len(r.Parts) == 0 && r.Lent == nil {
		return nil
	}
	all := *r
	all.Parts = slices.Clone(r.Parts)
	if r.Lent != nil && (r.Lent.Spent.Tokens > 0 || r.Lent.Spent.Cost != nil) {
		all.Parts = append(all.Parts, r.Lent.part())
	}
	all.leave()
	var list []share
	var sessions [][]part
	for _, p := range all.Parts {
		account := accounts[p.Binding]
		i := slices.IndexFunc(list, func(s share) bool { return s.Agent == p.Agent && s.Account == account })
		if i < 0 {
			list, sessions, i = append(list, share{Agent: p.Agent, Account: account}), append(sessions, nil), len(list)
		}
		sum := list[i].spent().plus(p.spent())
		list[i].amount, list[i].Model = amount{sum.tokens, sum.counts, sum.cost, p.Updated}, p.Model
		sessions[i] = append(sessions[i], p)
	}
	for i := range list {
		list[i].Since = since(sessions[i])
	}
	return list
}

const (
	// One reading starts the app of the account, so a window that asks often
	// gets the last one. Only a turn that has ended since is worth another.
	usagePause = time.Minute
	// A provider can take some time to price a conversation.
	settled = 10 * time.Minute
	// The usage page looks back a week. Later prices change nothing on it.
	shownAge  = 8 * 24 * time.Hour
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
		last, bills := s.usageRead[binding], st.unpriced(binding, s.turns, now)
		ended := len(bills) > 0 && bills[0].updated.After(last)
		if now.Sub(last) < usagePause && !ended {
			continue
		}
		if s.usageRead == nil {
			s.usageRead = make(map[string]time.Time)
		}
		s.usageRead[binding] = now
		sessions := make([]string, len(bills))
		for i, b := range bills {
			sessions[i] = b.session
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

// bill leads to the price of one session of a run.
type bill struct {
	session        string
	tokens, helped int64
	updated        time.Time
	cost           **cost
	priced         *time.Time
}

// bills lists the sessions of an account in which nobody works now.
func (st *state) bills(binding string, turns map[string]*turn) []bill {
	var list []bill
	for i := range st.Runs {
		r := &st.Runs[i]
		if r.Binding == binding && turns[r.ID] == nil {
			list = append(list, bill{r.Session, r.Tokens, r.Helped.Total, r.session().Updated, &r.Cost, &r.Priced})
		}
		for j := range r.Parts {
			if p := &r.Parts[j]; p.Binding == binding {
				list = append(list, bill{p.Session, p.Tokens, p.Helped, p.Updated, &p.Cost, &p.Priced})
			}
		}
	}
	return list
}

// unpriced lists the sessions of an account whose price is missing or can still
// change, the latest first.
func (st *state) unpriced(binding string, turns map[string]*turn, now time.Time) []bill {
	list := slices.DeleteFunc(st.bills(binding, turns), func(b bill) bool {
		// A local Codex estimate must still give way to the provider's price.
		given := *b.cost != nil && !(*b.cost).Partial && b.priced.IsZero() &&
			(!(*b.cost).Estimated || st.Bindings["codex"] != binding)
		return b.session == "" || b.tokens == 0 || given || now.Sub(b.updated) >= shownAge || !b.priced.Before(b.updated.Add(settled))
	})
	slices.SortFunc(list, func(a, b bill) int { return b.updated.Compare(a.updated) })
	return list[:min(len(list), maxPriced)]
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
	s.noteLimits(st, app, binding, report.Limits, began.UTC())
	dirty := false
	for _, b := range st.bills(binding, s.turns) {
		price, asked := report.Costs[b.session]
		if !asked || b.updated.After(began) {
			continue
		}
		// The price is no part of the conversation. Its revision stays, so a
		// message that is being written can still be sent.
		*b.priced = time.Now().UTC()
		if price != nil && (agents.Event{Cost: price}).Sensible() {
			// Subagents have sessions of their own, which this price may leave out.
			// It can also be from before the last turn, for as long as it settles.
			last, early := *b.cost, began.Before(b.updated.Add(settled))
			partial := price.Partial || price.Tokens < b.tokens && (price.FromTokens || b.helped > 0 || early && price.Tokens > 0) ||
				early && last != nil && last.Partial && last.Micros == price.Micros
			// The model groups lack cache writes. Prefer a complete local split
			// unless the provider gave a dollar amount.
			if !price.FromTokens || last == nil || last.Partial && !partial {
				*b.cost = &cost{price.Micros, price.Estimated, partial}
			}
		}
		dirty = true
	}
	if dirty {
		s.DB.Put("state", n, st)
	}
}
