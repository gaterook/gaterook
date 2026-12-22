package agents

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"os"
	"strings"
	"time"
)

// A report beyond these bounds is a mistake. They also keep the sum of many
// conversations far from an overflow.
const (
	maxTokens  = 1e12
	maxDollars = 1e6
)

// Tokens is what a conversation used, or a part of it. Input includes
// everything read from and written to the cache.
type Tokens struct {
	Input, Output, Total, Cached int64
	// Nil when the agent does not report what it wrote to the cache.
	CacheWrites *int64
}

// Plus adds up what two conversations used, or two parts of one.
func (t Tokens) Plus(o Tokens) Tokens {
	sum := Tokens{t.Input + o.Input, t.Output + o.Output, t.Total + o.Total, t.Cached + o.Cached, nil}
	switch {
	case t.Total == 0:
		sum.CacheWrites = o.CacheWrites
	case o.Total == 0:
		sum.CacheWrites = t.CacheWrites
	case t.CacheWrites != nil && o.CacheWrites != nil:
		writes := *t.CacheWrites + *o.CacheWrites
		sum.CacheWrites = &writes
	}
	return sum
}

// event makes these tokens the total of a report.
func (t Tokens) event(ev Event) Event {
	ev.Kind = "usage"
	ev.InputTokens, ev.OutputTokens, ev.TotalTokens, ev.CachedTokens, ev.CacheWrites = t.Input, t.Output, t.Total, t.Cached, t.CacheWrites
	return ev
}

// Cost is an amount in millionths of a US dollar.
type Cost struct {
	Micros int64
	// Estimated is true for a price worked out from a price list. It is no bill.
	Estimated bool
	// Partial is true when some of the reported tokens are not part of it.
	Partial bool
	// The tokens behind a price that the provider gave afterwards. Zero when it
	// does not say how many they are.
	Tokens int64
}

func dollars(amount *float64, estimated bool) *Cost {
	if amount == nil || *amount < 0 || *amount > maxDollars {
		return nil
	}
	return &Cost{Micros: int64(math.Round(*amount * 1e6)), Estimated: estimated}
}

// Limit is what a plan still allows in one of its windows, in percent.
type Limit struct {
	Left int
	// Reset is zero when the provider does not say when the window ends.
	Reset time.Time
}

// Limits holds the plan windows that an account reported. Nil means that the
// report did not mention the window, not that nothing is left of it.
type Limits struct{ FiveHour, Weekly *Limit }

func (l Limits) reported() bool { return l.FiveHour != nil || l.Weekly != nil }

// planLimit reads one window. A window that has ended says nothing about now.
func planLimit(used float64, reset time.Time) *Limit {
	left := time.Until(reset)
	if used < 0 || !reset.IsZero() && left <= 0 {
		return nil
	}
	if left > 40*24*time.Hour {
		reset = time.Time{}
	}
	return &Limit{100 - int(math.Round(min(used, 100))), reset}
}

func fromUnix(seconds *int64) time.Time {
	if seconds == nil {
		return time.Time{}
	}
	return time.Unix(*seconds, 0)
}

// codexLimits reads a full snapshot or a rolling update, which may hold only
// some of the windows. Plans can have further limits for single models.
func codexLimits(raw json.RawMessage) Limits {
	type window struct {
		UsedPercent                  *float64
		WindowDurationMins, ResetsAt *int64
	}
	var p struct {
		LimitID            *string
		Primary, Secondary *window
	}
	var limits Limits
	if json.Unmarshal(raw, &p) != nil || p.LimitID != nil && *p.LimitID != "codex" {
		return limits
	}
	for _, w := range []*window{p.Primary, p.Secondary} {
		if w == nil || w.UsedPercent == nil || w.WindowDurationMins == nil {
			continue
		}
		switch *w.WindowDurationMins {
		case 5 * 60:
			limits.FiveHour = planLimit(*w.UsedPercent, fromUnix(w.ResetsAt))
		case 7 * 24 * 60:
			limits.Weekly = planLimit(*w.UsedPercent, fromUnix(w.ResetsAt))
		}
	}
	return limits
}

// claudeLimits reads the answer to a get_usage request. Its percentages run
// from 0 to 100. An account without a plan has no limits.
func claudeLimits(raw json.RawMessage) Limits {
	type window struct {
		Utilization *float64
		ResetsAt    *time.Time `json:"resets_at"`
	}
	var p struct {
		Limits struct {
			FiveHour *window `json:"five_hour"`
			SevenDay *window `json:"seven_day"`
		} `json:"rate_limits"`
	}
	if json.Unmarshal(raw, &p) != nil {
		return Limits{}
	}
	read := func(w *window) *Limit {
		if w == nil || w.Utilization == nil {
			return nil
		}
		var reset time.Time
		if w.ResetsAt != nil {
			reset = *w.ResetsAt
		}
		return planLimit(*w.Utilization, reset)
	}
	return Limits{read(p.Limits.FiveHour), read(p.Limits.SevenDay)}
}

// claudeRate reads the report that comes with an answer. It gives the share of
// each window from 0 to 1. A warning can name its own window alone.
func claudeRate(raw json.RawMessage) Limits {
	type window struct {
		Utilization *float64
		ResetsAt    *int64
	}
	var p struct {
		window
		Status, RateLimitType string
		UnifiedWindows        struct {
			FiveHour *window `json:"five_hour"`
			SevenDay *window `json:"seven_day"`
		}
	}
	if json.Unmarshal(raw, &p) != nil {
		return Limits{}
	}
	if p.Utilization == nil && p.Status == "rejected" {
		all := 1.0
		p.Utilization = &all
	}
	read := func(name string, w *window) *Limit {
		if w == nil || w.Utilization == nil {
			w = &p.window
			if p.RateLimitType != name || w.Utilization == nil {
				return nil
			}
		}
		return planLimit(*w.Utilization*100, fromUnix(w.ResetsAt))
	}
	return Limits{read("five_hour", p.UnifiedWindows.FiveHour), read("seven_day", p.UnifiedWindows.SevenDay)}
}

// identity names the provider's account wherever it is signed in. A binding
// also depends on the profile, so one account can have several of them.
func identity(agent, account string) string {
	sum := sha256.Sum256([]byte("account\x00" + agent + "\x00" + account))
	return hex.EncodeToString(sum[:])
}

// Report is what a provider says about an account outside a turn.
type Report struct {
	Limits Limits
	// Costs has an entry for every conversation that the provider answered about,
	// by its session. Nil means that it has no price.
	Costs map[string]*Cost
}

// ReportsUsage tells which apps say what a conversation used and what a plan
// still allows. The others tell how full the context is.
func ReportsUsage(id string) bool { return id == "codex" || id == claudeID }

// ReadUsage asks for the plan limits of a signed-in account and for the price
// of its earlier conversations. It starts no conversation and never signs in.
// An answer counts only when the account of the binding is signed in before and
// after it. A provider that takes too long leaves the rest for the next time.
func ReadUsage(ctx context.Context, id, profile, binding string, sessions []string) (Report, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	dir := privateProfile(id, profile)
	switch {
	case binding == "":
		return Report{}, accountChanged
	case id == claudeID:
		return readClaudeUsage(ctx, dir, binding)
	case id == "codex":
		exe, err := verifiedCodex(ctx)
		if err != nil {
			return Report{}, err
		}
		p, err := start(ctx, exe, dir)
		if err != nil {
			return Report{}, err
		}
		defer p.close()
		return p.report(dir, binding, sessions)
	}
	return Report{}, unavailable
}

func (s *session) report(dir, binding string, sessions []string) (Report, error) {
	same := func() error {
		account, err := s.account()
		if err == nil && sessionKey(Request{Agent: "codex", Profile: dir}, account) != binding {
			err = accountChanged
		}
		return err
	}
	if err := same(); err != nil {
		return Report{}, err
	}
	r := Report{Costs: map[string]*Cost{}}
	var plan struct{ RateLimits json.RawMessage }
	// An account without a plan still has priced conversations.
	s.call("account/rateLimits/read", fields{"excludeResetCreditDetails": true}, &plan)
	if err := same(); err != nil {
		return Report{}, err
	}
	r.Limits = codexLimits(plan.RateLimits)
	for _, session := range sessions {
		thread := session[strings.LastIndexByte(session, ':')+1:]
		if !uuid.MatchString(thread) {
			continue
		}
		var answer struct {
			ThreadUsage *struct {
				ThreadID                                      string
				NativeUsageUsdMicros, EstimatedUsageUsdMicros *int64
				Groups                                        []struct{ TotalTokens int64 }
			}
		}
		if s.call("account/usage/read", fields{"threadId": thread}, &answer) != nil {
			continue
		}
		var price *Cost
		if u := answer.ThreadUsage; u != nil && u.ThreadID == thread {
			micros, estimated := u.NativeUsageUsdMicros, false
			if micros == nil {
				micros, estimated = u.EstimatedUsageUsdMicros, true
			}
			if micros != nil && *micros >= 0 && *micros <= maxDollars*1e6 {
				price = &Cost{Micros: *micros, Estimated: estimated}
				for _, group := range u.Groups {
					price.Tokens += group.TotalTokens
				}
			}
		}
		if same() != nil {
			break
		}
		r.Costs[session] = price
	}
	return r, nil
}

func readClaudeUsage(ctx context.Context, dir, binding string) (Report, error) {
	if !isApp(ctx, claudePath(), claudeBundle) {
		return Report{}, unavailable
	}
	exe, err := claudeBinary(ctx)
	if err != nil {
		return Report{}, err
	}
	same := func() (claudeIdentity, error) {
		account, err := claudeStatus(ctx, exe, dir)
		if err == nil && sessionKey(Request{Agent: claudeID, Profile: dir}, account.key()) != binding {
			err = accountChanged
		}
		return account, err
	}
	account, err := same()
	if err != nil {
		return Report{}, err
	}
	scratch, err := os.MkdirTemp(dir, "inspect-")
	if err != nil {
		return Report{}, unavailable
	}
	defer os.RemoveAll(scratch)
	// The binding opens the provider's hosts. Once keeps no conversation.
	p, err := openClaude(ctx, exe, dir, scratch, "", 0, Request{Binding: binding, Once: true}, false)
	if err != nil {
		return Report{}, err
	}
	defer p.close()
	info, err := p.initialize()
	if err != nil {
		return Report{}, err
	}
	if !info.matches(account) {
		return Report{}, accountChanged
	}
	var answer json.RawMessage
	if err = p.control(planRequest(), &answer); err != nil {
		return Report{}, err
	}
	if _, err = same(); err != nil {
		return Report{}, err
	}
	return Report{Limits: claudeLimits(answer)}, nil
}

// planRequest asks for the plan limits alone. Without the last field Claude
// Code would first read the whole history of the profile.
func planRequest() fields {
	return fields{"subtype": "get_usage", "skip_behaviors": true}
}
