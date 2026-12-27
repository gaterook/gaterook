package workspace

import "github.com/gaterook/gaterook/backend/internal/agents"

// estimate prices the main agent alone. The models of its subagents can differ.
func (s spent) estimate(model string, helped agents.Tokens) *cost {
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
	price := agents.EstimateCodex(model, t)
	if price == nil {
		return nil
	}
	return &cost{Micros: price.Micros, Estimated: true, Partial: helped.Total > 0}
}

// Earlier builds saved the split even when Codex returned no price. A closed
// session has only the total of its subagents, so their split cannot be removed.
func (p *part) backfill(helped agents.Tokens) bool {
	if p.Agent != "codex" || p.Cost != nil || p.Helped != helped.Total {
		return false
	}
	p.Cost = p.spent().estimate(p.Model, helped)
	if p.Cost == nil {
		return false
	}
	if p.Helped > 0 {
		return true
	}
	for i := range p.Past {
		a := &p.Past[i]
		if a.Cost == nil {
			a.Cost = a.spent().estimate(p.Model, agents.Tokens{})
		}
	}
	return true
}
