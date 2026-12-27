package agents

import (
	"regexp"
	"strings"
)

// Standard text rates in billionths of a dollar per token. Family defaults
// cover new releases. List a version only when it differs or has no family.
// https://developers.openai.com/api/docs/pricing/ (December 7, 2026)
// https://platform.claude.com/docs/en/about-claude/pricing
type tokenRates struct{ input, read, write, output int64 }

var familyRates = map[string]tokenRates{
	"gpt-astra":     {8000, 400, 10000, 40000},
	"gpt-sol":       {2000, 100, 2500, 10000},
	"gpt-terra":     {1000, 50, 1250, 5000},
	"gpt-luna":      {100, 10, 125, 500},
	"claude-fable":  {10000, 1000, 12500, 50000},
	"claude-mythos": {10000, 1000, 12500, 50000},
	"claude-opus":   {5000, 500, 6250, 25000},
	"claude-sonnet": {2000, 200, 2500, 10000},
	"claude-haiku":  {1000, 100, 1250, 5000},
}

var releaseRates = map[string]tokenRates{
	"gpt-astra-6":       {10000, 1000, 12500, 50000},
	"gpt-5.4":           {2500, 250, 0, 15000},
	"gpt-codex-5.3":     {1750, 175, 0, 14000},
	"claude-opus-4.0":   {15000, 1500, 18750, 75000},
	"claude-opus-4.1":   {15000, 1500, 18750, 75000},
	"claude-sonnet-4.6": {3000, 300, 3750, 15000},
	"claude-haiku-3.5":  {800, 80, 1000, 4000},
}

var (
	priceSeparators = strings.NewReplacer(" ", "-", "_", "-")
	priceRelease    = regexp.MustCompile(`-[0-9]+(?:[.-][0-9]+)*`)
	priceDate       = regexp.MustCompile(`-20[0-9]{2}-?[0-9]{2}-?[0-9]{2}$`)
)

// The version can come before or after the family. Match the entire remaining
// name so that a variant such as "sol-preview" never inherits Sol's rate.
func ratesFor(agent, model string) (tokenRates, bool) {
	id := strings.ToLower(strings.TrimSpace(model))
	id = priceSeparators.Replace(id)
	switch agent {
	case "codex":
		id = "gpt-" + strings.TrimPrefix(strings.TrimPrefix(id, "openai/"), "gpt-")
	case claudeID:
		id = strings.TrimSuffix(strings.TrimSuffix(id, "[1m]"), "-(1m-context)")
		id = "claude-" + strings.TrimPrefix(strings.TrimPrefix(id, "anthropic/"), "claude-")
	default:
		return tokenRates{}, false
	}
	id = priceDate.ReplaceAllString(id, "")
	if pos := priceRelease.FindStringIndex(id); pos != nil {
		family := id[:pos[0]] + id[pos[1]:]
		version := strings.ReplaceAll(id[pos[0]+1:pos[1]], "-", ".")
		if rate, ok := releaseRates[family+"-"+version]; ok {
			return rate, true
		}
		id = family
	}
	rate, ok := familyRates[id]
	return rate, ok
}

// EstimateCost prices only a known family with a complete, consistent split.
// Reads and writes are already in input. Round only after adding all categories.
func EstimateCost(agent, model string, t Tokens) *Cost {
	rate, ok := ratesFor(agent, model)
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

// EstimateCodex prices a Codex token breakdown.
func EstimateCodex(model string, t Tokens) *Cost {
	return EstimateCost("codex", model, t)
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
