package agents

// Standard short-context text rates from https://developers.openai.com/api/docs/pricing/
// (December 7, 2026), in billionths of a dollar per token. Writes use the
// 30-minute tier. A zero write rate means that this tier has no listed price.
var codexRates = map[string]struct{ input, read, write, output int64 }{
	"gpt-6.2-astra": {8000, 400, 10000, 40000},
	"gpt-6.2-sol":   {2000, 100, 2500, 10000},
	"gpt-6-astra":   {10000, 1000, 12500, 50000},
	"gpt-6.1-sol":   {2000, 100, 2500, 10000},
	"gpt-6.1-terra": {1000, 50, 1250, 5000},
	"gpt-6-luna":    {100, 10, 125, 500},
	"gpt-5.4":       {2500, 250, 0, 15000},
	"gpt-5.3-codex": {1750, 175, 0, 14000},
}

// EstimateCodex prices only a known model with a complete, consistent split.
// Reads and writes are already in input. Round only after adding all categories.
func EstimateCodex(model string, t Tokens) *Cost {
	rate, ok := codexRates[model]
	if !ok || t.Total <= 0 || t.Total > maxTokens || t.Input < 0 || t.Input > t.Total || t.Output != t.Total-t.Input ||
		t.Cached < 0 || t.Cached > t.Input {
		return nil
	}
	var writes int64
	if t.CacheWrites != nil {
		writes = *t.CacheWrites
		if writes < 0 || writes > t.Input-t.Cached || writes > 0 && rate.write == 0 {
			return nil
		}
	}
	input := t.Input - t.Cached - writes
	nanos := input*rate.input + t.Cached*rate.read + writes*rate.write + t.Output*rate.output
	micros := (nanos + 500) / 1000
	if micros > maxDollars*1e6 {
		return nil
	}
	return &Cost{Micros: micros, Estimated: true, FromTokens: true, Tokens: t.Total}
}

type codexBill struct {
	ThreadID                                      string
	NativeUsageUsdMicros, EstimatedUsageUsdMicros *int64
	Groups                                        []codexGroup
}

type codexGroup struct {
	Model                                             string
	InputTokens, NetNewInputTokens, CachedInputTokens *int64
	OutputTokens, TotalTokens                         *int64
}

func (g codexGroup) estimate() *Cost {
	if g.CachedInputTokens == nil || g.OutputTokens == nil {
		return nil
	}
	t := Tokens{Cached: *g.CachedInputTokens, Output: *g.OutputTokens}
	switch {
	case g.InputTokens != nil:
		t.Input = *g.InputTokens
	case g.NetNewInputTokens != nil:
		t.Input = *g.NetNewInputTokens + t.Cached
	default:
		return nil
	}
	t.Total = t.Input + t.Output
	if g.TotalTokens != nil && *g.TotalTokens != t.Total {
		return nil
	}
	return EstimateCodex(g.Model, t)
}

// A thread can have a dollar amount, only a breakdown by model, or neither.
// Credits have no fixed dollar value. A reported zero is a real price.
func (b codexBill) price() *Cost {
	for i, micros := range []*int64{b.NativeUsageUsdMicros, b.EstimatedUsageUsdMicros} {
		if micros == nil || *micros < 0 || *micros > maxDollars*1e6 {
			continue
		}
		price := &Cost{Micros: *micros, Estimated: i == 1}
		for _, g := range b.Groups {
			if g.TotalTokens != nil && *g.TotalTokens >= 0 && *g.TotalTokens <= maxTokens-price.Tokens {
				price.Tokens += *g.TotalTokens
			}
		}
		return price
	}

	price := &Cost{Estimated: true, FromTokens: true}
	for _, g := range b.Groups {
		group := g.estimate()
		if group == nil {
			price.Partial = true
			continue
		}
		price.Micros += group.Micros
		price.Tokens += group.Tokens
		if price.Micros > maxDollars*1e6 || price.Tokens > maxTokens {
			return nil
		}
	}
	if price.Tokens == 0 {
		return nil
	}
	return price
}
