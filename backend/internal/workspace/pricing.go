package workspace

import "github.com/gaterook/gaterook/backend/internal/agents"

// estimate prices the main agent alone. The models of its subagents can differ.
func (s spent) estimate(agent, model string, helped agents.Tokens) *cost {
	if s.counts == nil {
		return nil
	}
	c := s.counts
	t := agents.Tokens{Total: s.tokens - helped.Total, Input: c.Input - helped.Input,
		Output: c.Output - helped.Output, Cached: c.CacheReads - helped.Cached, CacheWrites: c.CacheWrites}
	if helped.Total > 0 && c.CacheWrites != nil {
		if helped.CacheWrites == nil {
			return nil
		}
		writes := *c.CacheWrites - *helped.CacheWrites
		t.CacheWrites = &writes
	}
	price := agents.EstimateCost(agent, model, t)
	if price == nil {
		return nil
	}
	return &cost{Micros: price.Micros, Estimated: true, Partial: helped.Total > 0}
}

// Earlier builds saved the split even when Codex returned no price. A closed
// session has only the total of its subagents, so their split cannot be removed.
func (p *part) backfill(helped agents.Tokens) bool {
	if !agents.ReportsUsage(p.Agent) || p.Cost != nil || p.Helped != helped.Total {
		return false
	}
	p.Cost = p.spent().estimate(p.Agent, p.Model, helped)
	if p.Cost == nil {
		return false
	}
	if p.Helped > 0 {
		return true
	}
	for i := range p.Past {
		a := &p.Past[i]
		if a.Cost == nil {
			a.Cost = a.spent().estimate(p.Agent, p.Model, agents.Tokens{})
		}
	}
	return true
}

// Older runs can name the account's default instead of a specific release.
// Use the same model the picker displays, only for the matching account.
// This is a view of the old counts, so it never changes a saved model or price.
func (s *Service) estimateDefaults(st *state) {
	for id, catalog := range s.models.catalogs {
		if !agents.ReportsUsage(id) || !st.Connected[id] || catalog.DefaultModel == "" {
			continue
		}
		if _, ok := catalog.Preview(id, st.Bindings[id]); !ok {
			continue
		}
		estimate := func(p part, helped agents.Tokens) *cost {
			if p.Agent != id || p.Binding != catalog.Binding || p.Model != "" || p.Cost != nil {
				return p.Cost
			}
			p.Model = catalog.DefaultModel
			p.backfill(helped)
			return p.Cost
		}
		for i := range st.Runs {
			r := &st.Runs[i]
			r.Cost = estimate(r.session(), r.Helped)
			for j := range r.Parts {
				p := &r.Parts[j]
				p.Cost = estimate(*p, agents.Tokens{})
			}
		}
	}
}
