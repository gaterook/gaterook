package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/store"
)

func number(n int64) *int64 { return &n }

// report is what an agent says about its present turn, or about all of them.
func report(turn bool, input, output int64, micros int64) agents.Event {
	ev := agents.Event{Kind: "usage", Turn: turn, InputTokens: input, OutputTokens: output, CachedTokens: input / 2, CacheWrites: number(1), TotalTokens: input + output}
	if micros >= 0 {
		ev.Cost = &agents.Cost{Micros: micros}
	}
	return ev
}

func TestTurnsAddUpAndRepeatsDoNot(t *testing.T) {
	r := &run{}
	if wire := string(encodeRun(t, r.summary)); strings.Contains(wire, "usage") || strings.Contains(wire, "cost") || strings.Contains(wire, "counts") {
		t.Fatal("invented a report", wire)
	}
	check := func(step string, tokens int64, split counts, price *cost) {
		t.Helper()
		if r.Tokens != tokens || r.Counts == nil || r.Counts.Input != split.Input || r.Counts.Output != split.Output || r.Counts.CacheReads != split.CacheReads ||
			fmt.Sprint(r.Cost) != fmt.Sprint(price) {
			t.Fatal(step, r.Tokens, r.Counts, r.Cost)
		}
	}
	first := r.spent()
	r.use(report(true, 10, 1, -1), first)
	r.use(report(true, 20, 2, -1), first)
	check("the replies of a turn replace each other", 22, counts{Input: 20, Output: 2, CacheReads: 10}, nil)
	r.use(report(true, 30, 5, 400), first)
	r.use(report(true, 30, 5, 400), first)
	check("a repeated result", 35, counts{Input: 30, Output: 5, CacheReads: 15}, &cost{Micros: 400})
	second := r.spent()
	r.use(report(true, 10, 1, -1), second)
	check("a turn without a price yet", 46, counts{Input: 40, Output: 6, CacheReads: 20}, &cost{Micros: 400, Partial: true})
	r.use(report(true, 10, 5, 0), second)
	check("a measured zero is a price", 50, counts{Input: 40, Output: 10, CacheReads: 20}, &cost{Micros: 400})
	if *r.Counts.CacheWrites != 2 || *second.counts.CacheWrites != 1 {
		t.Fatal("cache writes", *r.Counts.CacheWrites, *second.counts.CacheWrites)
	}
	// The developer stopped the third turn before its result.
	r.use(report(true, 8, 2, -1), r.spent())
	fourth := r.spent()
	estimated := report(true, 10, 10, 50)
	estimated.Cost.Estimated = true
	r.use(estimated, fourth)
	check("what a stopped turn used stays without a price", 80, counts{Input: 58, Output: 22, CacheReads: 29}, &cost{Micros: 450, Estimated: true, Partial: true})
	silent := report(true, 0, 0, -1)
	silent.TotalTokens, silent.CacheWrites = 0, nil
	r.use(silent, r.spent())
	if r.Tokens != 80 || r.Cost.Micros != 450 {
		t.Fatal("an empty report changed the totals", r.Tokens, r.Cost)
	}
	// Without a split for every part there is none for the sum.
	r.use(agents.Event{Kind: "usage", Turn: true, TotalTokens: 20}, r.spent())
	if r.Tokens != 100 || r.Counts != nil {
		t.Fatal("split of a part", r.Tokens, r.Counts)
	}
	writes := report(true, 10, 1, 1)
	writes.CacheWrites = nil
	r = &run{}
	r.use(report(true, 10, 1, 1), r.spent())
	r.use(writes, r.spent())
	if r.Counts.CacheWrites != nil {
		t.Fatal("cache writes of a part", *r.Counts.CacheWrites)
	}
	// The first priced turn after one without a price.
	r = &run{}
	r.use(report(true, 10, 1, -1), r.spent())
	r.use(report(true, 10, 1, 7), r.spent())
	if r.Cost == nil || *r.Cost != (cost{Micros: 7, Partial: true}) {
		t.Fatal("hid that a turn has no price", r.Cost)
	}
}

func TestReportsOfAWholeConversationReplaceEachOther(t *testing.T) {
	r := &run{}
	ev := report(false, 800, 100, -1)
	ev.ContextUsed, ev.ContextWindow = 120, 400
	r.use(ev, spent{tokens: 5})
	if r.Tokens != 900 || r.Usage == nil || *r.Usage != (usage{ContextLeft: 280, ContextSize: 400}) || r.Counts.Input != 800 || r.Cost != nil {
		t.Fatal(r.Tokens, r.Usage, r.Counts, r.Cost)
	}
	// A total without a window, or an impossible reading, keeps the last one.
	r.use(agents.Event{Kind: "usage", TotalTokens: 950}, r.spent())
	r.use(agents.Event{Kind: "usage", TotalTokens: 960, ContextUsed: 500, ContextWindow: 400}, r.spent())
	if r.Tokens != 960 || *r.Usage != (usage{ContextLeft: 280, ContextSize: 400}) || r.Counts != nil {
		t.Fatal(r.Tokens, r.Usage, r.Counts)
	}
	// Context and price alone say nothing about the tokens.
	r.use(agents.Event{Kind: "usage", ContextUsed: 200, ContextWindow: 400, Cost: &agents.Cost{Micros: 30}}, r.spent())
	if r.Tokens != 960 || r.Usage.ContextLeft != 200 || *r.Cost != (cost{Micros: 30}) {
		t.Fatal(r.Tokens, r.Usage, r.Cost)
	}
	r.use(agents.Event{Kind: "usage", TotalTokens: 960}, r.spent())
	if r.Cost.Partial {
		t.Fatal("a repeated report made the price partial")
	}
	r.use(agents.Event{Kind: "usage", TotalTokens: 1200}, r.spent())
	if *r.Cost != (cost{Micros: 30, Partial: true}) {
		t.Fatal("the price does not cover the new tokens", r.Cost)
	}
	kept := encodeRun(t, r.summary)
	for _, ev := range []agents.Event{
		{Kind: "usage", TotalTokens: -1},
		{Kind: "usage", TotalTokens: 1 << 62},
		{Kind: "usage", TotalTokens: 2000, CacheWrites: number(-4)},
		{Kind: "usage", TotalTokens: 2000, Cost: &agents.Cost{Micros: -4}},
	} {
		if r.use(ev, r.spent()); !bytes.Equal(encodeRun(t, r.summary), kept) {
			t.Fatal("took a report that nobody can mean", ev)
		}
	}
}

// An app can leave its subagents out of the next report on the conversation.
func TestSubagentsStayCounted(t *testing.T) {
	r := &run{}
	say := func(before spent, own, helped int64) {
		t.Helper()
		ev := report(false, own, 0, -1)
		if helped > 0 {
			ev.Helped = agents.Tokens{Input: helped, Total: helped, Cached: helped, CacheWrites: number(2)}
			ev.InputTokens, ev.TotalTokens, ev.CachedTokens, ev.CacheWrites = own+helped, own+helped, own/2+helped, number(3)
		}
		r.use(ev, before)
	}
	check := func(step string, tokens, helped int64) {
		t.Helper()
		if r.Tokens != tokens || r.Counts.Input != tokens || r.Helped.Total != helped {
			t.Fatal(step, r.Tokens, r.Counts, r.Helped)
		}
	}
	first := r.spent()
	say(first, 100, 0)
	say(first, 100, 50)
	say(first, 100, 50)
	say(first, 120, 70)
	check("the first turn", 190, 70)
	second := r.spent()
	say(second, 200, 0)
	check("without the subagents of the first turn", 270, 70)
	say(second, 200, 30)
	check("with those of the second one", 300, 100)
	if r.Counts.CacheReads != 200 || *r.Counts.CacheWrites != 5 {
		t.Fatal(r.Counts.CacheReads, *r.Counts.CacheWrites)
	}
	r.leave()
	if len(r.Parts) != 1 || r.Parts[0].Tokens != 300 || r.Parts[0].Helped != 100 || r.Helped.Total != 0 {
		t.Fatal("kept the subagents of another session", r.Parts, r.Helped)
	}
}

func TestContextBelongsToTheModelThatReportedIt(t *testing.T) {
	r := &run{summary: summary{Model: "one"}}
	r.choose("two")
	if r.Model != "two" || r.Previous != nil {
		t.Fatal("explained a reading that never was", r.Previous)
	}
	result := report(true, 90, 10, 5)
	result.ContextUsed, result.ContextWindow = 100, 400
	r.use(result, r.spent())
	read := *r.Usage
	r.choose("three")
	r.choose("four")
	if r.Usage != nil || r.Previous == nil || r.Previous.Model != "two" || *r.Previous.Usage != read || r.Tokens != 100 {
		t.Fatal("lost the last reading", r.Usage, r.Previous)
	}
	r.choose("two")
	if r.Previous != nil || r.Usage == nil || *r.Usage != read {
		t.Fatal("the same model has the same context", r.Usage, r.Previous)
	}
	r.choose("three")
	// During a turn the runner names only what is in use. The size of the
	// other model's context says nothing about this one.
	during := report(true, 200, 10, -1)
	during.ContextUsed = 210
	before := r.spent()
	r.use(during, before)
	if r.Usage != nil || r.Previous != nil || r.Tokens != 310 {
		t.Fatal(r.Usage, r.Previous, r.Tokens)
	}
	during.ContextWindow = 1000
	r.use(during, before)
	during.ContextUsed, during.ContextWindow = 300, 0
	r.use(during, before)
	if *r.Usage != (usage{ContextLeft: 700, ContextSize: 1000}) {
		t.Fatal(r.Usage)
	}
	// The developer can pick the model of the next message during the turn.
	r.choose("four")
	during.ContextUsed = 400
	r.use(during, before)
	if r.Model != "four" || r.Usage != nil || r.Previous.Model != "three" || r.Previous.Usage.ContextLeft != 600 {
		t.Fatal("gave the reading to another model", r.Usage, r.Previous)
	}
	r = &run{summary: summary{Model: "one"}}
	before = r.spent()
	r.choose("two")
	r.use(result, before)
	if r.Usage != nil || r.Previous == nil || r.Previous.Model != "one" || r.Previous.Usage.ContextLeft != 300 {
		t.Fatal("the first reading of the turn", r.Usage, r.Previous)
	}
}

// Each account keeps what it used in a run, over all of its sessions there.
func TestEachAccountKeepsWhatItUsed(t *testing.T) {
	s := runWorkspace(t)
	work := signedIn("codex", "private-work", "private-identity-work", "work@example.com")
	second := signedIn("cursor", "private-cursor", "private-identity-cursor", "dev@example.com")
	connect(t, s, second)
	connect(t, s, work)
	now := time.Now().UTC().Truncate(time.Second)
	change(t, s, func(st *state) {
		r := run{summary: summary{ID: "run", Agent: "codex", Model: "one", Status: "In review", Revision: 4}, Binding: work.Binding}
		turn := func(session string, age time.Duration, ev agents.Event) {
			r.Session, r.Updated = "private-session-"+session, now.Add(-age)
			r.use(ev, r.spent())
		}
		next := func(app agents.App, model string) {
			r.Next, r.NextBinding = &choice{Agent: app.ID, Model: model}, app.Binding
			s.change(&r)
		}
		first := report(false, 100, 10, -1)
		first.Helped = agents.Tokens{Input: 30, Total: 30}
		turn("first", 3*time.Hour, first)
		// The figures of a session belong to the model that reported them.
		r.choose("two")
		next(second, "")
		turn("second", 2*time.Hour, report(true, 7, 1, 50))
		next(work, "three")
		turn("third", time.Hour, report(false, 40, 5, -1))
		next(second, "")
		untouched := run{summary: summary{ID: "quiet", Agent: "codex", Status: "In review"}, Binding: work.Binding}
		untouched.Next, untouched.NextBinding = &choice{Agent: "codex"}, "private-later"
		st.Runs = []run{r, untouched}
	})
	shares := func() ([]share, usageSnapshot) {
		t.Helper()
		snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
		if err != nil {
			t.Fatal(err)
		}
		var view struct{ Runs []runView }
		if json.Unmarshal(encodeRun(t, snap), &view) != nil || len(view.Runs[1].Shares) != 0 {
			t.Fatal("shares of a run with one account", view)
		}
		// The run itself counts all of them. Cursor is back and has said nothing yet.
		if r := view.Runs[0]; !r.Unmeasured || r.Tokens != 163 || r.Counts.Input != 147 || r.Counts.Output != 16 || !r.Cost.Partial {
			t.Fatal("the totals of the run", r.Tokens, r.Counts, r.Cost)
		}
		return view.Runs[0].Shares, usageOf(t, s)
	}
	// While another app is picked, nothing on screen counts for its context.
	change(t, s, func(st *state) {
		st.Runs[1].Usage = &usage{ContextLeft: 1, ContextSize: 2}
		quiet := st.view(&st.Runs[1], nil, map[string]string{"private-later": "later"})
		if quiet.NextAccount != "later" || quiet.Usage != nil || !quiet.Unmeasured || st.Runs[1].Usage == nil || quiet.Shares != nil {
			t.Fatal("the context of the app that goes", quiet)
		}
	})
	list, snap := shares()
	if len(list) != 2 || list[0].Account != snap.account("work@example.com").ID || list[1].Account != snap.account("dev@example.com").ID || len(snap.Accounts) != 3 {
		t.Fatal("wrong accounts", list, snap.Accounts)
	}
	if a := list[0]; a.Agent != "codex" || a.Model != "three" || a.Tokens != 155 || a.Counts.Input != 140 || a.Cost != nil || !a.Updated.Equal(now.Add(-time.Hour)) {
		t.Fatal("two sessions of one account", a)
	}
	if a := list[1]; a.Agent != "cursor" || a.Tokens != 8 || a.Cost == nil || *a.Cost != (cost{Micros: 50}) || !a.Updated.Equal(now.Add(-2*time.Hour)) {
		t.Fatal("an account that has not worked again yet", a)
	}

	// The provider prices the sessions that the run has left as well.
	var asked []string
	read := func(_ context.Context, _, _, _ string, sessions []string) (agents.Report, error) {
		asked = sessions
		return agents.Report{Costs: map[string]*agents.Cost{"private-session-first": {Micros: 900, Tokens: 80}, "private-session-third": {Micros: 100}, "private-session-second": {Micros: 1}}}, nil
	}
	s.turns["run"] = &turn{}
	if _, err := s.refreshUsage(t.Context(), []byte(`{}`), read); err != nil || !slices.Equal(asked, []string{"private-session-third", "private-session-first"}) {
		t.Fatal(asked, err)
	}
	delete(s.turns, "run")
	r := stored(t, s, "run")
	if len(r.Parts) != 3 || *r.Parts[0].Cost != (cost{Micros: 900, Partial: true}) || *r.Parts[2].Cost != (cost{Micros: 100}) || r.Parts[1].Cost.Micros != 50 || r.Parts[0].Model != "one" {
		t.Fatal("a price without the subagents is not the whole one", r.Parts)
	}
	if list, _ = shares(); *list[0].Cost != (cost{Micros: 1000, Partial: true}) {
		t.Fatal(list[0].Cost)
	}

	// The account keeps its name while a run still shows it.
	personal := signedIn("codex", "private-personal", "private-identity-personal", "me@example.com")
	connect(t, s, personal)
	if _, snap = shares(); snap.account("work@example.com").ID != list[0].Account {
		t.Fatal("forgot who used the tokens", snap.Accounts)
	}
}

func TestFirstCountsOfLeftAppsStay(t *testing.T) {
	s := runWorkspace(t)
	change(t, s, func(st *state) {
		st.Runs = []run{{summary: summary{ID: "run", Agent: "codex", Status: "In review", Tokens: 5}, Earlier: map[string]int64{"cursor": 900, "claude-desktop": 40}}}
	})
	for range 2 {
		if err := s.Recover(); err != nil {
			t.Fatal(err)
		}
	}
	r := stored(t, s, "run")
	if !maps.Equal(r.left(), map[string]int64{"cursor": 900, "claude-desktop": 40}) || len(r.Parts) != 2 || r.Earlier != nil || r.Tokens != 5 {
		t.Fatal(r.Parts, r.Earlier)
	}
	if v := (&state{}).view(r, nil, nil); len(v.Shares) != 3 || v.Shares[2].Agent != "codex" || v.Shares[2].Tokens != 5 || v.Shares[0].Account != "" || v.Tokens != 945 || v.Unmeasured {
		t.Fatal(v)
	}
}

type usageSnapshot struct {
	Accounts []accountView
	Runs     []struct {
		ID, Account string
		Revision    int64
		Updated     time.Time
		Cost        *cost
	}
}

func usageOf(t *testing.T, s *Service) usageSnapshot {
	t.Helper()
	snap, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	wire := encodeRun(t, snap)
	if bytes.Contains(wire, []byte("private-")) {
		t.Fatal("the snapshot shows a binding, an identity or a session")
	}
	var result usageSnapshot
	if err := json.Unmarshal(wire, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func (u usageSnapshot) account(name string) accountView {
	for _, a := range u.Accounts {
		if a.Name == name {
			return a
		}
	}
	return accountView{}
}

func signedIn(id, binding, identity, name string) agents.App {
	return agents.App{ID: id, Binding: binding, Identity: identity, Account: name, Installed: true, Ready: true}
}

func connect(t *testing.T, s *Service, app agents.App) {
	t.Helper()
	bindAccount(t, s, app.ID, app.Binding)
	if _, err := s.applyDiscovery(t.Context(), []agents.App{app}, false, nil); err != nil {
		t.Fatal(err)
	}
}

func TestLimitsBelongToTheConnectedAccount(t *testing.T) {
	s := runWorkspace(t)
	work := signedIn("codex", "private-work", "private-identity-work", "work@example.com")
	copied := signedIn("codex", "cli:private-work", "private-identity-work", "work@example.com")
	personal := signedIn("codex", "private-personal", "private-identity-personal", "work@example.com")
	connect(t, s, work)
	change(t, s, func(st *state) {
		for i, binding := range []string{work.Binding, copied.Binding, personal.Binding, ""} {
			st.Runs = append(st.Runs, run{summary: summary{ID: fmt.Sprint(i), Agent: "codex", Status: "In review"}, Binding: binding})
		}
	})
	reset := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	s.reported("codex", work.Binding, agents.Limits{FiveHour: &agents.Limit{Left: 81, Reset: reset}, Weekly: &agents.Limit{Left: 56}})
	// A rolling report mentions one window. The other one keeps its reading.
	s.reported("codex", work.Binding, agents.Limits{FiveHour: &agents.Limit{Left: 80, Reset: reset}})
	s.reported("codex", personal.Binding, agents.Limits{FiveHour: &agents.Limit{Left: 1}})
	snap := usageOf(t, s)
	own := snap.account("work@example.com")
	if len(snap.Accounts) != 3 || !own.Connected || own.Limits.FiveHour == nil || own.Limits.FiveHour.Left != 80 || !own.Limits.FiveHour.Reset.Equal(reset) || own.Limits.Weekly == nil || own.Limits.Weekly.Left != 56 || own.Limits.Weekly.Checked.IsZero() {
		t.Fatal("wrong limits", snap.Accounts)
	}
	if snap.Runs[0].Account != own.ID || snap.Runs[3].Account != "" {
		t.Fatal("a run lost its account", snap.Runs)
	}

	// One provider account can be signed in to two profiles. It has one plan.
	connect(t, s, copied)
	snap = usageOf(t, s)
	if len(snap.Accounts) != 2 || snap.Runs[0].Account != snap.Runs[1].Account || snap.account("work@example.com").Limits.FiveHour == nil {
		t.Fatal("one account is shown twice", snap)
	}

	// Another account has the same e-mail address, and no limits of its own yet.
	connect(t, s, personal)
	snap = usageOf(t, s)
	if len(snap.Accounts) != 2 || snap.Runs[2].Account == snap.Runs[0].Account || snap.Runs[2].Account == "" {
		t.Fatal("two accounts became one", snap)
	}
	for _, a := range snap.Accounts {
		if a.Limits != (limits{}) || a.Connected != (a.ID == snap.Runs[2].Account) || a.Name != "work@example.com" {
			t.Fatal("showed the limits of an account that is not connected", a)
		}
	}

	// A new session of the application still knows whose runs they were.
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(s.Root, "test", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s = &Service{Root: s.Root, DB: db, Ctx: t.Context()}
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	if got := usageOf(t, s); fmt.Sprint(got.Accounts) != fmt.Sprint(snap.Accounts) {
		t.Fatal("forgot the accounts", got.Accounts)
	}

	// The account comes back with its last reading. Nothing shows it meanwhile.
	if _, err := s.Handle(t.Context(), "agent.disconnect", []byte(`{"id":"codex"}`)); err != nil {
		t.Fatal(err)
	}
	for _, a := range usageOf(t, s).Accounts {
		if a.Connected || a.Limits != (limits{}) {
			t.Fatal("limits outlive the connection", a)
		}
	}
	connect(t, s, work)
	if own = usageOf(t, s).account("work@example.com"); own.Limits.FiveHour == nil || own.Limits.FiveHour.Left != 80 {
		t.Fatal("lost a reading that is still true", own)
	}

	// Without its runs an account leaves no trace.
	change(t, s, func(st *state) { st.Runs = nil })
	connect(t, s, personal)
	if list, _ := s.accounts(); len(list) != 1 || list[0].Binding != personal.Binding {
		t.Fatal("kept an account that nothing shows", list)
	}
}

func TestAWindowThatEndedSaysNothing(t *testing.T) {
	now := time.Now()
	for name, test := range map[string]struct {
		l    *limit
		live bool
	}{
		"missing":              {nil, false},
		"before its end":       {&limit{Left: 5, Reset: now.Add(time.Minute), Checked: now.Add(-30 * time.Hour)}, true},
		"after its end":        {&limit{Left: 5, Reset: now.Add(-time.Minute), Checked: now.Add(-2 * time.Hour)}, false},
		"end unknown":          {&limit{Left: 5, Checked: now.Add(-time.Hour)}, true},
		"end unknown, too old": {&limit{Left: 5, Checked: now.Add(-5 * time.Hour)}, false},
	} {
		if (test.l.live(5*time.Hour, now) != nil) != test.live {
			t.Error(name)
		}
	}
	old := &limit{Left: 5, Checked: now.Add(-time.Hour)}
	if old.renew(nil, now) != old || old.renew(&agents.Limit{Left: 5}, now).Checked != now || (*limit)(nil).renew(&agents.Limit{Left: 7}, now).Left != 7 {
		t.Fatal("a report must renew its own window alone")
	}
}

func TestDamagedAccountsLeaveTheWorkspaceUsable(t *testing.T) {
	s := runWorkspace(t)
	if err := s.DB.Put(accountsKey, 0, map[string]any{"accounts": 7}); err != nil {
		t.Fatal(err)
	}
	if got := usageOf(t, s); len(got.Accounts) != 0 {
		t.Fatal(got.Accounts)
	}
	connect(t, s, signedIn("codex", "private-work", "private-identity", "work@example.com"))
	if got := usageOf(t, s); got.account("work@example.com").ID == "" {
		t.Fatal("cannot replace a damaged record", got.Accounts)
	}
}

func TestUsageRefresh(t *testing.T) {
	s := runWorkspace(t)
	ctx := t.Context()
	connect(t, s, signedIn("codex", "cli:private-work", "private-identity", "work@example.com"))
	connect(t, s, signedIn("cursor", "private-cursor", "private-identity-cursor", "dev@example.com"))
	now := time.Now().UTC()
	change(t, s, func(st *state) {
		add := func(id string, age time.Duration, edit func(*run)) {
			r := run{summary: summary{ID: id, Agent: "codex", Status: "In review", Tokens: 10, Revision: 4, Updated: now.Add(-age)}, Binding: "cli:private-work", Session: "private-session-" + id}
			edit(&r)
			st.Runs = append(st.Runs, r)
		}
		add("new", time.Minute, func(*run) {})
		add("old", time.Hour, func(r *run) { r.Cost = &cost{Micros: 5, Estimated: true, Partial: true} })
		add("priced", 2*time.Hour, func(r *run) { r.Priced = now.Add(-time.Hour) })
		add("priced early", 2*time.Hour+time.Second, func(r *run) { r.Priced = now.Add(-119 * time.Minute) })
		add("given", 0, func(r *run) { r.Cost = &cost{Micros: 7} })
		add("running", 0, func(*run) {})
		add("last month", 30*24*time.Hour, func(*run) {})
		add("silent", 0, func(r *run) { r.Tokens = 0 })
		add("other", 0, func(r *run) { r.Binding = "private-personal" })
		add("cursor", 0, func(r *run) { r.Agent, r.Binding = "cursor", "private-cursor" })
		for i := range 30 {
			add(fmt.Sprint("many ", i), 24*time.Hour+time.Duration(i)*time.Minute, func(*run) {})
		}
	})
	s.turns["running"] = &turn{}
	var asked []string
	calls := 0
	read := func(_ context.Context, id, profile, binding string, sessions []string) (agents.Report, error) {
		calls++
		asked = sessions
		if id != "codex" || binding != "cli:private-work" || profile != agents.CLIProfile(s.agentProfile()) {
			t.Error("asked for another account", id, profile, binding)
		}
		return agents.Report{
			Limits: agents.Limits{FiveHour: &agents.Limit{Left: 40}},
			Costs: map[string]*agents.Cost{
				"private-session-new": {Micros: 120000}, "private-session-old": nil,
				"private-session-running": {Micros: 1}, "private-session-other": {Micros: 1},
			},
		}, nil
	}
	for _, input := range []string{``, `[]`, `{"id":"other"}`, `{"id":"codex","binding":"private-work"}`} {
		if _, err := s.refreshUsage(ctx, []byte(input), read); !errors.Is(err, invalid) {
			t.Fatal("accepted", input, err)
		}
	}
	if fresh, err := s.refreshUsage(ctx, []byte(`{"id":"cursor"}`), read); err != nil || fresh != false || calls != 0 {
		t.Fatal("asked an app that reports nothing", fresh, err)
	}
	if fresh, err := s.refreshUsage(ctx, []byte(`{}`), read); err != nil || fresh != true || calls != 1 {
		t.Fatal(fresh, calls, err)
	}
	if len(asked) != maxPriced || !slices.Equal(asked[:4], []string{"private-session-new", "private-session-old", "private-session-priced early", "private-session-many 0"}) {
		t.Fatal("wrong conversations", asked)
	}
	snap := usageOf(t, s)
	costs := map[string]cost{}
	for _, r := range snap.Runs {
		if r.Revision != 4 {
			t.Fatal("a price is no new message", r.ID, r.Revision)
		}
		if r.Cost != nil {
			costs[r.ID] = *r.Cost
		}
	}
	if !maps.Equal(costs, map[string]cost{"new": {Micros: 120000}, "old": {Micros: 5, Estimated: true, Partial: true}, "given": {Micros: 7}}) {
		t.Fatal("wrong prices", costs)
	}
	if r := stored(t, s, "new"); !r.Updated.Equal(now.Add(-time.Minute)) || r.Priced.IsZero() {
		t.Fatal("moved the run in the lists", r.Updated)
	}
	if a := snap.account("work@example.com"); a.Limits.FiveHour == nil || a.Limits.FiveHour.Left != 40 {
		t.Fatal("no limits", a)
	}
	// A window that asks again gets the last reading, until another turn ends.
	again := func(want int) {
		t.Helper()
		before := calls
		fresh, err := s.refreshUsage(ctx, []byte(`{"id":"codex"}`), read)
		if err != nil || calls != want || fresh != (calls > before) {
			t.Fatal("started the app", calls, "times", fresh, err)
		}
	}
	again(1)
	change(t, s, func(st *state) {
		r := &st.Runs[slices.IndexFunc(st.Runs, func(r run) bool { return r.ID == "new" })]
		r.Tokens, r.Cost.Partial, r.Updated = 20, true, time.Now().UTC()
	})
	again(2)
	again(2)
	if asked[0] != "private-session-new" {
		t.Fatal("left out the turn that has ended", asked)
	}
}

func TestLateUsageOfAnotherAccountIsDropped(t *testing.T) {
	for name, meanwhile := range map[string]func(t *testing.T, s *Service){
		"switch": func(t *testing.T, s *Service) {
			connect(t, s, signedIn("codex", "private-personal", "private-identity-personal", "personal@example.com"))
		},
		"disconnect": func(t *testing.T, s *Service) {
			if _, err := s.Handle(t.Context(), "agent.disconnect", []byte(`{"id":"codex"}`)); err != nil {
				t.Fatal(err)
			}
		},
		"failure": nil,
		"next turn": func(t *testing.T, s *Service) {
			change(t, s, func(st *state) { st.Runs[0].Updated = time.Now().UTC() })
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := runWorkspace(t)
			connect(t, s, signedIn("codex", "private-work", "private-identity", "work@example.com"))
			change(t, s, func(st *state) {
				st.Runs = []run{{summary: summary{ID: "run", Agent: "codex", Status: "In review", Tokens: 10, Updated: time.Now().Add(-time.Minute).UTC()}, Binding: "private-work", Session: "private-session"}}
			})
			_, err := s.refreshUsage(t.Context(), []byte(`{}`), func(context.Context, string, string, string, []string) (agents.Report, error) {
				r := agents.Report{Limits: agents.Limits{Weekly: &agents.Limit{Left: 3}}, Costs: map[string]*agents.Cost{"private-session": {Micros: 9}}}
				if meanwhile == nil {
					return r, errors.New("private-account changed")
				}
				meanwhile(t, s)
				return r, nil
			})
			if err != nil {
				t.Fatal("a provider that does not answer is no failure of the window", err)
			}
			snap := usageOf(t, s)
			if snap.Runs[0].Cost != nil {
				t.Fatal("priced a conversation that went on")
			}
			for _, a := range snap.Accounts {
				if name != "next turn" && a.Limits != (limits{}) {
					t.Fatal("took the limits of another account", a)
				}
			}
		})
	}
}

func TestOneReadingAtATime(t *testing.T) {
	s := runWorkspace(t)
	connect(t, s, signedIn("codex", "private-work", "private-identity", "work@example.com"))
	var calls atomic.Int32
	open := make(chan struct{})
	read := func(ctx context.Context, _, _, _ string, _ []string) (agents.Report, error) {
		calls.Add(1)
		select {
		case <-open:
		case <-ctx.Done():
		}
		return agents.Report{}, ctx.Err()
	}
	done := make(chan error)
	go func() {
		_, err := s.refreshUsage(t.Context(), []byte(`{}`), read)
		done <- err
	}()
	for calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	// The rest of the workspace goes on while the provider thinks.
	usageOf(t, s)
	if _, err := s.refreshUsage(t.Context(), []byte(`{}`), read); err != nil || calls.Load() != 1 {
		t.Fatal(calls.Load(), err)
	}
	close(open)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.refreshUsage(ctx, []byte(`{}`), read); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
