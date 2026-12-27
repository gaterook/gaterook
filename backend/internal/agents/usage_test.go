package agents

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func left(l *Limit) int {
	if l == nil {
		return -1
	}
	return l.Left
}

func TestPlanLimits(t *testing.T) {
	soon := time.Now().Add(2 * time.Hour).Truncate(time.Second)
	at, past, far := soon.Unix(), time.Now().Add(-time.Minute).Unix(), time.Now().Add(400*24*time.Hour).Unix()
	iso := soon.UTC().Format("2006-01-02T15:04:05.000000+00:00")
	for _, test := range []struct {
		name             string
		read             func(json.RawMessage) Limits
		raw              string
		fiveHour, weekly int
		reset            bool
	}{
		{"codex snapshot", codexLimits, fmt.Sprintf(`{"limitId":"codex","primary":{"usedPercent":19,"windowDurationMins":300,"resetsAt":%d},"secondary":{"usedPercent":44,"windowDurationMins":10080,"resetsAt":%d}}`, at, at), 81, 56, true},
		{"codex windows are told apart by their length", codexLimits, fmt.Sprintf(`{"primary":{"usedPercent":44,"windowDurationMins":10080,"resetsAt":%d}}`, at), -1, 56, false},
		{"codex rolling update without windows", codexLimits, `{"limitId":"codex","primary":null,"secondary":null}`, -1, -1, false},
		{"codex limit of one model", codexLimits, fmt.Sprintf(`{"limitId":"codex_other","primary":{"usedPercent":19,"windowDurationMins":300,"resetsAt":%d}}`, at), -1, -1, false},
		{"codex window of another length", codexLimits, `{"primary":{"usedPercent":19,"windowDurationMins":43200},"secondary":{"usedPercent":19}}`, -1, -1, false},
		{"codex over the limit", codexLimits, fmt.Sprintf(`{"primary":{"usedPercent":130,"windowDurationMins":300,"resetsAt":%d}}`, at), 0, -1, true},
		{"codex negative share", codexLimits, `{"primary":{"usedPercent":-1,"windowDurationMins":300}}`, -1, -1, false},
		{"codex window that ended", codexLimits, fmt.Sprintf(`{"primary":{"usedPercent":90,"windowDurationMins":300,"resetsAt":%d}}`, past), -1, -1, false},
		{"codex impossible reset", codexLimits, fmt.Sprintf(`{"primary":{"usedPercent":90,"windowDurationMins":300,"resetsAt":%d}}`, far), 10, -1, false},
		{"codex other shape", codexLimits, `[]`, -1, -1, false},
		{"claude plan", claudeLimits, `{"rate_limits":{"five_hour":{"utilization":36.4,"resets_at":"` + iso + `"},"seven_day":{"utilization":58.0,"resets_at":"` + iso + `"},"seven_day_opus":null}}`, 64, 42, true},
		{"claude window that has not started", claudeLimits, `{"rate_limits":{"five_hour":{"utilization":0,"resets_at":null},"seven_day":null}}`, 100, -1, false},
		{"claude account without a plan", claudeLimits, `{"rate_limits_available":false,"rate_limits":null}`, -1, -1, false},
		{"claude other shape", claudeLimits, `{"rate_limits":{"five_hour":"soon"}}`, -1, -1, false},
		{"claude rate of the five hours", claudeRate, fmt.Sprintf(`{"status":"allowed_warning","rateLimitType":"five_hour","utilization":0.88,"resetsAt":%d}`, at), 12, -1, true},
		{"claude rate of the week", claudeRate, `{"status":"allowed","rateLimitType":"seven_day","utilization":0.5}`, -1, 50, false},
		{"claude rate without a share", claudeRate, `{"status":"allowed","rateLimitType":"five_hour"}`, -1, -1, false},
		{"claude refuses", claudeRate, fmt.Sprintf(`{"status":"rejected","rateLimitType":"five_hour","resetsAt":%d}`, at), 0, -1, true},
		{"claude rate of both windows", claudeRate, fmt.Sprintf(`{"status":"allowed","rateLimitType":"five_hour","resetsAt":%d,"unifiedWindows":{"five_hour":{"utilization":0.36,"resetsAt":%d,"status":"allowed"},"seven_day":{"utilization":0.58,"resetsAt":%d}}}`, at, at, at), 64, 42, true},
		{"claude warning beside both windows", claudeRate, `{"status":"allowed_warning","rateLimitType":"seven_day","utilization":0.9,"unifiedWindows":{"five_hour":{"utilization":0.2},"seven_day":{"utilization":0.91}}}`, 80, 9, false},
		{"claude refuses beside one window", claudeRate, fmt.Sprintf(`{"status":"rejected","rateLimitType":"five_hour","resetsAt":%d,"unifiedWindows":{"seven_day":{"utilization":0.58}}}`, at), 0, 42, true},
		{"claude windows without a share", claudeRate, `{"status":"allowed","rateLimitType":"five_hour","unifiedWindows":{"five_hour":{"status":"allowed"},"seven_day":null}}`, -1, -1, false},
		{"claude rate of one model", claudeRate, `{"status":"allowed","rateLimitType":"seven_day_opus","utilization":0.5}`, -1, -1, false},
		{"no report", claudeRate, ``, -1, -1, false},
	} {
		got := test.read(json.RawMessage(test.raw))
		if left(got.FiveHour) != test.fiveHour || left(got.Weekly) != test.weekly {
			t.Error(test.name, left(got.FiveHour), left(got.Weekly))
		}
		if got.FiveHour != nil && got.FiveHour.Reset.IsZero() == test.reset || test.reset && !got.FiveHour.Reset.Equal(soon) {
			t.Error(test.name, got.FiveHour)
		}
	}
}

func TestClaudeReportsWhatTheTurnUsed(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	reply := func(message, parent string, input, output int) string {
		return fmt.Sprintf(`{"type":"assistant","session_id":%q,"parent_tool_use_id":%s,"message":{"id":%q,"model":"opus","usage":{"input_tokens":%d,"cache_read_input_tokens":10,"output_tokens":%d}}}`, id, parent, message, input, output)
	}
	result := func(subtype, rest string) string {
		return `{"type":"result","session_id":"` + id + `","subtype":"` + subtype + `","result":"Done","usage":{"input_tokens":30,"cache_read_input_tokens":20,"output_tokens":5}` + rest + `}`
	}
	const models = `,"modelUsage":{"opus":{"inputTokens":30,"outputTokens":5,"cacheReadInputTokens":20,"cacheCreationInputTokens":4,"contextWindow":200,"costBasis":"list"},"haiku":{"inputTokens":6,"outputTokens":1,"costBasis":%q}}`
	type report struct {
		total, used, window int64
		cost                Cost
	}
	for _, test := range []struct {
		name   string
		frames []string
		want   []report
		ok     bool
	}{
		{"replies count once each until the result", []string{reply("one", "null", 5, 1), reply("one", "null", 5, 1), reply("two", `"tool"`, 7, 1), reply("three", "null", 9, 1), result("success", fmt.Sprintf(models, "list")+`,"total_cost_usd":0.0189305`)},
			[]report{{total: 16, used: 16}, {total: 34, used: 16}, {total: 54, used: 20}, {66, 20, 200, Cost{Micros: 18931, Estimated: true}}}, true},
		{"a turn that failed was charged for", []string{result("error_during_execution", fmt.Sprintf(models, "list")+`,"total_cost_usd":0.5`)}, []report{{total: 66, cost: Cost{Micros: 500000, Estimated: true}}}, false},
		{"unknown billing basis uses family rates", []string{result("success", fmt.Sprintf(models, "unknown")+`,"total_cost_usd":0.5`)}, []report{{total: 66, cost: Cost{Micros: 321, Estimated: true}}}, true},
		{"prices by model alone", []string{result("success", `,"modelUsage":{"opus":{"inputTokens":60,"costUSD":0.02},"haiku":{"inputTokens":3,"costUSD":0.001}}`)}, []report{{total: 63, cost: Cost{Micros: 21000, Estimated: true}}}, true},
		{"one price and one family rate", []string{result("success", `,"modelUsage":{"opus":{"inputTokens":60,"costUSD":0.02},"haiku":{"inputTokens":3}}`)}, []report{{total: 63, cost: Cost{Micros: 20003, Estimated: true}}}, true},
		{"missing model price", []string{result("success", `,"modelUsage":{"opus":{"inputTokens":60,"costUSD":0.02},"unlisted":{"inputTokens":3}}`)}, []report{{total: 63}}, true},
		{"no counts by model", []string{result("success", `,"total_cost_usd":0`)}, []report{{total: 55, cost: Cost{Estimated: true}}}, true},
		{"what came since the last answer", []string{result("success", fmt.Sprintf(models, "list")+`,"total_cost_usd":0.5,"model_usage_since_last_result":{"opus":{"inputTokens":30,"outputTokens":5,"cacheReadInputTokens":20,"cacheCreationInputTokens":4,"costUSD":0.02,"costBasis":"list"},"haiku":{"inputTokens":3,"outputTokens":1,"costUSD":0.001}}`)},
			[]report{{total: 63, cost: Cost{Micros: 21000, Estimated: true}}}, true},
		{"a new model without a price", []string{result("success", `,"total_cost_usd":0.5,"model_usage_since_last_result":{"unlisted":{"inputTokens":60,"costUSD":0.02,"costBasis":"unknown"}}`)}, []report{{total: 60}}, true},
		{"nothing since the last answer", []string{result("success", `,"total_cost_usd":0.5,"model_usage_since_last_result":"later"`)}, []report{{total: 55}}, true},
		{"counts that make no sense", []string{result("success", `,"modelUsage":{"opus":{"inputTokens":-900}},"total_cost_usd":-1`)}, []report{{total: 55}}, true},
		{"other shapes", []string{result("success", `,"modelUsage":[],"total_cost_usd":"free"`)}, []report{{total: 55}}, true},
	} {
		p := &claudeStream{input: claudeWrite{io.Discard}, lines: bufio.NewScanner(strings.NewReader(strings.Join(test.frames, "\n")))}
		var got []report
		said := false
		err := p.turn(t.Context(), Request{Session: id, Prompt: "test", current: func() bool { return true }}, 0, func(e Event) {
			said = said || e.Kind == "message"
			if e.Kind != "usage" {
				return
			}
			if !e.Turn || !e.Sensible() || e.InputTokens+e.OutputTokens != e.TotalTokens {
				t.Error(test.name, e)
			}
			r := report{total: e.TotalTokens, used: e.ContextUsed, window: e.ContextWindow}
			if e.Cost != nil {
				r.cost = *e.Cost
			}
			got = append(got, r)
		})
		if (err == nil) != test.ok || said != test.ok || fmt.Sprint(got) != fmt.Sprint(test.want) {
			t.Error(test.name, got, said, err)
		}
	}
}

// Claude Code answers more than once while its subagents work. What it says
// before the last answer never takes back a part of an earlier total.
func TestClaudeAddsUpTheAnswersOfATurn(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	reply := func(message, parent string, input, output int) string {
		return fmt.Sprintf(`{"type":"assistant","session_id":%q,"parent_tool_use_id":%s,"message":{"id":%q,"model":"opus","usage":{"input_tokens":%d,"output_tokens":%d}}}`, id, parent, message, input, output)
	}
	result := func(subtype, text string, input, all int, price string) string {
		return fmt.Sprintf(`{"type":"result","session_id":%q,"subtype":%q,"result":%q,"usage":{"input_tokens":%d,"output_tokens":1},"modelUsage":{"opus":{"inputTokens":%d,"outputTokens":3,"contextWindow":200}},"total_cost_usd":%s}`, id, subtype, text, input, all, price)
	}
	frames := []string{
		`{"type":"system","subtype":"session_state_changed","state":"running"}`,
		reply("one", "null", 10, 1),
		result("success", "Two readers are at work.", 10, 17, "0.1"),
		reply("one", "null", 10, 1),
		reply("two", `"tool"`, 5, 1),
		reply("two", `"tool"`, 5, 3),
		result("success", "", 4, 32, "0.2"),
		reply("three", "null", 7, 1),
		result("error_during_execution", "", 7, 47, "0.3"),
	}
	p := &claudeStream{input: claudeWrite{io.Discard}, lines: bufio.NewScanner(strings.NewReader(strings.Join(frames, "\n")))}
	var got []string
	err := p.turn(t.Context(), Request{Session: id, Prompt: "test", current: func() bool { return true }}, 0, func(e Event) {
		switch {
		case e.Kind == "message":
			got = append(got, e.Text)
		case e.Cost == nil:
			got = append(got, fmt.Sprint(e.TotalTokens, e.ContextUsed))
		default:
			got = append(got, fmt.Sprint(e.TotalTokens, e.ContextUsed, e.Cost.Micros, e.Cost.Partial))
		}
	})
	want := []string{"11 11", "20 11 100000 false", "Two readers are at work.", "26 11 100000 true", "28 11 100000 true", "35 11 200000 false", "43 8 200000 true", "50 8 300000 false"}
	if !errors.Is(err, protocolError) || !slices.Equal(got, want) {
		t.Fatalf("%q %v", got, err)
	}
}

// askedTurn plays a turn in which the runner answers the question about the
// plan. The question carries a random id, so the frames are made from it.
func askedTurn(t *testing.T, session string, frames func(request string) []string) (events []Event, err error) {
	t.Helper()
	answers, sent := io.Pipe()
	defer answers.Close()
	requests, input := io.Pipe()
	go func() {
		defer sent.Close()
		lines := bufio.NewScanner(requests)
		lines.Scan()
		if !strings.Contains(lines.Text(), `"type":"user"`) {
			t.Error("the prompt must not wait", lines.Text())
		}
		lines.Scan()
		var f claudeFrame
		if json.Unmarshal(lines.Bytes(), &f) != nil || !strings.Contains(lines.Text(), `"detached":true`) || !strings.Contains(lines.Text(), `"skip_behaviors":true`) {
			t.Error(lines.Text())
		}
		for _, frame := range frames(f.RequestID) {
			io.WriteString(sent, frame+"\n")
		}
	}()
	p := &claudeStream{input: input, lines: bufio.NewScanner(answers)}
	err = p.turn(t.Context(), Request{Session: session, Prompt: "test", current: func() bool { return true }}, 0, func(e Event) { events = append(events, e) })
	return events, err
}

func planAnswer(request, rest string) string {
	return fmt.Sprintf(`{"type":"control_response","response":{"subtype":"success","request_id":%q,"response":{%s}}}`, request, rest)
}

// A process that ended by itself saves its totals, and every later one begins
// with them. They were counted when they were reported.
func TestClaudeNeverCountsAnEarlierTurnAgain(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	const saved = `"session":{"total_cost_usd":0.02,"model_usage":{"opus":{"inputTokens":1000,"outputTokens":500}}}`
	reply := `{"type":"assistant","session_id":"` + id + `","message":{"id":"one","model":"opus","usage":{"input_tokens":30,"output_tokens":5}}}`
	result := `{"type":"result","session_id":"` + id + `","subtype":"success","result":"Done","usage":{"input_tokens":30,"output_tokens":5},"total_cost_usd":0.05,"modelUsage":{"opus":{"inputTokens":1030,"outputTokens":505,"contextWindow":200}}}`
	since := strings.Replace(result, `"modelUsage"`, `"model_usage_since_last_result":{"opus":{"inputTokens":30,"outputTokens":5,"costUSD":0.03}},"modelUsage"`, 1)
	for _, test := range []struct {
		name   string
		frames func(string) []string
		total  int64
		cost   int64
	}{
		{"saved totals", func(r string) []string { return []string{planAnswer(r, saved), reply, result} }, 35, 30000},
		// They may already include this turn, so nothing can be taken away.
		{"answer after a reply", func(r string) []string { return []string{reply, planAnswer(r, saved), result} }, 1535, 50000},
		{"a runner that tells what is new", func(r string) []string { return []string{reply, planAnswer(r, saved), since} }, 35, 30000},
		{"totals taken away once", func(r string) []string { return []string{planAnswer(r, saved), reply, since} }, 35, 30000},
		{"another answer", func(string) []string { return []string{planAnswer("another", saved), reply, result} }, 1535, 50000},
		{"totals that cannot be right", func(r string) []string {
			return []string{planAnswer(r, strings.Replace(strings.Replace(saved, "1000", "9000", 1), "0.02", "9", 1)), reply, result}
		}, 35, -1},
	} {
		events, err := askedTurn(t, id, test.frames)
		if err != nil || len(events) < 2 {
			t.Fatal(test.name, events, err)
		}
		got, cost := events[len(events)-2], int64(-1)
		if got.Cost != nil {
			cost = got.Cost.Micros
		}
		if got.Kind != "usage" || got.TotalTokens != test.total || cost != test.cost || got.ContextUsed != 35 {
			t.Error(test.name, got, cost)
		}
	}
}

// A stopped turn was charged for as well. Its runner says how much, and does
// nothing else any more.
func TestClaudeReportsWhatAStoppedTurnUsed(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	const reply = `{"type":"assistant","session_id":"` + id + `","message":{"id":"one","model":"opus","usage":{"input_tokens":30,"output_tokens":1}}}`
	const ask = `{"type":"control_request","request_id":"ask","request":{"subtype":"can_use_tool","tool_name":"Agent","input":{}}}`
	const result = `{"type":"result","session_id":"` + id + `","subtype":"error_during_execution","is_error":true,"result":"Partly","usage":{},"modelUsage":{"opus":{"inputTokens":30,"outputTokens":85,"contextWindow":200}},"total_cost_usd":0.03,"model_usage_since_last_result":{"opus":{"inputTokens":30,"outputTokens":85,"costUSD":0.03}}}`
	const idle = `{"type":"system","subtype":"session_state_changed","state":"idle"}`
	for _, test := range []struct {
		name   string
		frames []string
		want   string
	}{
		{"result", []string{ask, result}, "31 false|115 30000"},
		// Only a subagent was at work, so the main agent has nothing to answer.
		{"no result", []string{idle, result}, "31 false"},
		{"a runner that is stuck", nil, "31 false"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			answers, sent := io.Pipe()
			requests, input := io.Pipe()
			var allowed atomic.Int32
			go func() {
				for lines := bufio.NewScanner(requests); lines.Scan(); {
					switch {
					case strings.Contains(lines.Text(), `"type":"user"`):
						go io.WriteString(sent, reply+"\n")
					case strings.Contains(lines.Text(), `"subtype":"interrupt"`) && test.frames != nil:
						go io.WriteString(sent, strings.Join(test.frames, "\n")+"\n")
					case strings.Contains(lines.Text(), `"behavior":"allow"`):
						allowed.Add(1)
					}
				}
			}()
			p := &claudeStream{input: input, lines: bufio.NewScanner(answers), cancel: func() { sent.Close() }}
			var got []string
			began := time.Now()
			err := p.turn(ctx, Request{Session: id, Prompt: "test", current: func() bool { return true }}, 0, func(e Event) {
				if e.Kind != "usage" {
					t.Error("a stopped turn goes on", e)
				} else if e.Cost != nil {
					got = append(got, fmt.Sprint(e.TotalTokens, e.Cost.Micros))
				} else {
					got = append(got, fmt.Sprint(e.TotalTokens, e.Cost != nil))
				}
				stop()
			})
			if err != context.Canceled || strings.Join(got, "|") != test.want || allowed.Load() != 0 || time.Since(began) > 3*time.Second {
				t.Fatal(got, err, allowed.Load(), time.Since(began))
			}
		})
	}
}

// The question of a subagent can wait for a check of the account when the
// developer stops the turn.
func TestAStoppedTurnAllowsNothing(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	const ask = `{"type":"control_request","request_id":"ask","request":{"subtype":"can_use_tool","tool_name":"Agent","input":{}}}`
	for _, stops := range []bool{false, true} {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		var out output
		var checks atomic.Int32
		p := &claudeStream{input: &out, lines: bufio.NewScanner(strings.NewReader(ask)), cancel: func() {}}
		p.turn(ctx, Request{Session: id, Prompt: "test", current: func() bool {
			if checks.Add(1) == 2 && stops {
				stop()
			}
			return true
		}}, 0, func(Event) {})
		p.writes.Lock()
		if allowed := strings.Contains(out.String(), `"behavior":"allow"`); allowed == stops || checks.Load() != 2 {
			t.Fatal(stops, checks.Load(), out.String())
		}
		p.writes.Unlock()
	}
}

// The provider charged the account that the turn began with.
func TestClaudeReportsUsageOfATurnWhoseAccountIsGone(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	const result = `{"type":"result","session_id":"` + id + `","subtype":"success","result":"Private","usage":{"input_tokens":30,"output_tokens":5}}`
	var checks atomic.Int32
	p := &claudeStream{input: claudeWrite{io.Discard}, lines: bufio.NewScanner(strings.NewReader(result))}
	var got []Event
	err := p.turn(t.Context(), Request{Session: id, Prompt: "test", current: func() bool { return checks.Add(1) == 1 }}, 0, func(e Event) { got = append(got, e) })
	if err != accountChanged || len(got) != 1 || got[0].TotalTokens != 35 {
		t.Fatal(got, err)
	}
}

func TestClaudeReportsLimitsDuringATurn(t *testing.T) {
	const id = "d09948e4-4709-4f83-8810-77aedb25fa18"
	events, err := askedTurn(t, id, func(request string) []string {
		return []string{
			planAnswer("another", `"rate_limits":{"five_hour":{"utilization":1}}`),
			planAnswer(request, `"rate_limits":{"five_hour":{"utilization":30,"resets_at":null}}`),
			`{"type":"rate_limit_event","session_id":"` + id + `","rate_limit_info":{"status":"allowed","rateLimitType":"seven_day","utilization":0.4}}`,
			`{"type":"rate_limit_event","session_id":"` + id + `","rate_limit_info":"later"}`,
			`{"type":"control_response","response":{"subtype":"error","request_id":"` + request + `","error":"Unsupported"}}`,
			`{"type":"result","session_id":"` + id + `","subtype":"success","result":"Done","usage":{"input_tokens":8,"output_tokens":4}}`,
		}
	})
	var got []string
	for _, e := range events {
		if e.Kind == "limits" {
			got = append(got, fmt.Sprint(left(e.Limits.FiveHour), left(e.Limits.Weekly)))
		}
	}
	if err != nil || strings.Join(got, "|") != "70 -1|-1 60" {
		t.Fatal(got, err)
	}
	// A single answer has no use for them.
	var once bytes.Buffer
	p := &claudeStream{input: claudeWrite{&once}, lines: bufio.NewScanner(strings.NewReader(""))}
	p.turn(t.Context(), Request{Once: true, Session: id, Prompt: "test", current: func() bool { return true }}, 0, func(Event) {})
	if strings.Contains(once.String(), "get_usage") {
		t.Fatal(once.String())
	}
}

func TestCodexTokenPrices(t *testing.T) {
	writes := int64(100_000)
	tokens := Tokens{Input: 1_000_000, Cached: 600_000, Output: 10_000, Total: 1_010_000}
	if got := EstimateCodex("gpt-6.2-sol", tokens); got == nil || got.Micros != 960_000 || !got.Estimated {
		t.Fatal(got)
	}
	tokens.CacheWrites = &writes
	if got := EstimateCodex("gpt-6.2-sol", tokens); got == nil || got.Micros != 1_010_000 {
		t.Fatal("cache writes were counted twice", got)
	}
	if got := EstimateCodex("gpt-6-luna", Tokens{Input: 5, Total: 5}); got == nil || got.Micros != 1 {
		t.Fatal("round to a microdollar", got)
	}
	for _, model := range []string{"gpt-6.2-sol-preview", "gpt-5.4", ""} {
		if got := EstimateCodex(model, tokens); got != nil {
			t.Error("no rate for this model or its writes", model, got)
		}
	}
	for _, bad := range []Tokens{
		{}, {Total: 10}, {Total: 7, Input: 7, Cached: 8}, {Total: 7, Input: 7, CacheWrites: &writes},
		{Total: 1, Input: 1, Cached: -1}, {Total: maxTokens, Output: maxTokens},
	} {
		if got := EstimateCodex("gpt-6.2-sol", bad); got != nil {
			t.Error("invalid estimate", bad, got)
		}
	}
}

func TestModelFamilyRates(t *testing.T) {
	for _, test := range []struct {
		agent, model string
		micros       int64
	}{
		{"codex", "GPT-6.3-Astra", 8000},
		{"codex", "astra", 8000},
		{"codex", "openai/gpt-7.12-astra", 8000},
		{"codex", "GPT Astra 6", 10000},
		{"codex", "gpt-6-astra", 10000},
		{"codex", "gpt-7-sol", 2000},
		{"codex", "Luna", 100},
		{"codex", "gpt-6.4-terra", 1000},
		{"codex", "gpt-5.4", 2500},
		{"codex", "gpt-5.3-codex", 1750},
		{claudeID, "Opus", 5000},
		{claudeID, "opus[1m]", 5000},
		{claudeID, "claude-opus-4-1-20250805", 15000},
		{claudeID, "Claude Opus 4.1 (1M context)", 15000},
		{claudeID, "anthropic/claude-fable-5-2", 10000},
		{claudeID, "claude-3-5-haiku-20241022", 800},
		{claudeID, "claude-sonnet-4-6", 3000},
		{claudeID, "claude-sonnet-5", 2000},
		{"codex", "claude-opus-5", 0},
		{claudeID, "gpt-6.3-astra", 0},
		{"codex", "gpt-6.3-astral", 0},
		{"codex", "gpt-6.3-astra-sol", 0},
		{"cursor", "gpt-6.3-astra", 0},
	} {
		got := EstimateCost(test.agent, test.model, Tokens{Total: 1000, Input: 1000})
		if test.micros == 0 {
			if got != nil {
				t.Error("unexpected price", test, got)
			}
		} else if got == nil || !got.Estimated || got.Micros != test.micros {
			t.Error(test, got)
		}
	}
}

func TestCodexUsageBelongsToTheBoundAccount(t *testing.T) {
	const thread = "d09948e4-4709-4f83-8810-77aedb25fa18"
	account := func(n int, member string) string {
		return fmt.Sprintf(`{"id":%d,"result":{"account":{"type":"chatgpt","email":"dev@example.com"},"userId":%q}}`, n, member)
	}
	const limits = `{"id":2,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":19,"windowDurationMins":300}}}}`
	usage := func(n int, id, price string) string {
		return fmt.Sprintf(`{"id":%d,"result":{"summary":{},"threadUsage":{"threadId":%q,"estimatedUsageCreditsMicros":9,"groups":[]%s}}}`, n, id, price)
	}
	dir := temp(t)
	binding := sessionKey(Request{Agent: "codex", Profile: dir}, "member\x00dev@example.com\x00")
	key := sessionKey(Request{Agent: "codex", Profile: dir, Directories: []string{"/one"}}, "member\x00dev@example.com\x00")
	const other = "a09948e4-4709-4f83-8810-77aedb25fa18"
	const native = `,"nativeUsageUsdMicros":120000`
	grouped := func(price, more string) string {
		groups := `"groups":[{"model":"gpt-6.2-sol","inputTokens":100,"cachedInputTokens":60,"outputTokens":10,"totalTokens":110}` + more + `]`
		return strings.Replace(usage(4, thread, price), `"groups":[]`, groups, 1)
	}
	begin := func(member string) []string { return []string{account(1, "member"), limits, account(3, member)} }
	for _, test := range []struct {
		name   string
		frames []string
		left   int
		costs  map[string]*Cost
	}{
		{"reported price", []string{usage(4, thread, native+`,"estimatedUsageUsdMicros":7`), account(5, "member")}, 81, map[string]*Cost{key + thread: {Micros: 120000}}},
		{"estimated price", []string{usage(4, thread, `,"nativeUsageUsdMicros":null,"estimatedUsageUsdMicros":380000`), account(5, "member")}, 81, map[string]*Cost{key + thread: {Micros: 380000, Estimated: true}}},
		{"tokens behind the price", []string{strings.Replace(usage(4, thread, native), `"groups":[]`, `"groups":[{"model":"gpt","totalTokens":700},{"totalTokens":null},{"totalTokens":50}]`, 1), account(5, "member")}, 81, map[string]*Cost{key + thread: {Micros: 120000, Tokens: 750}}},
		{"model prices", []string{grouped("", `,{"model":"gpt-6-astra","netNewInputTokens":10,"cachedInputTokens":5,"outputTokens":2}`), account(5, "member")}, 81, map[string]*Cost{key + thread: {Micros: 391, Tokens: 127, Estimated: true, FromTokens: true}}},
		{"incomplete breakdown", []string{grouped("", `,{"model":"unknown","totalTokens":10},{"model":"gpt-6-astra","inputTokens":10,"outputTokens":2}`), account(5, "member")}, 81, map[string]*Cost{key + thread: {Micros: 186, Tokens: 110, Estimated: true, FromTokens: true, Partial: true}}},
		{"a provider zero wins", []string{grouped(`,"nativeUsageUsdMicros":0`, ""), account(5, "member")}, 81, map[string]*Cost{key + thread: {Tokens: 110}}},
		{"unknown is not zero", []string{usage(4, thread, ""), account(5, "member")}, 81, map[string]*Cost{key + thread: nil}},
		{"another conversation", []string{usage(4, other, native), account(5, "member")}, 81, map[string]*Cost{key + thread: nil}},
		{"negative price", []string{usage(4, thread, `,"nativeUsageUsdMicros":-5`), account(5, "member")}, 81, map[string]*Cost{key + thread: nil}},
		{"no billing route", []string{`{"id":4,"error":{"code":-32000}}`, `{"id":5,"error":{"code":-32000}}`}, 81, nil},
		// What was read before a failure stays, and the rest is asked for again.
		{"one conversation fails", []string{`{"id":4,"error":{"code":-32000}}`, usage(5, other, native), account(6, "member")}, 81, map[string]*Cost{key + other: {Micros: 120000}}},
		{"the provider takes too long", []string{usage(4, thread, native), account(5, "member")}, 81, map[string]*Cost{key + thread: {Micros: 120000}}},
		{"the account changed meanwhile", []string{usage(4, thread, native), account(5, "other"), usage(6, other, native), account(7, "other")}, 81, nil},
	} {
		out := new(output)
		p := &session{in: out, out: bufio.NewScanner(strings.NewReader(strings.Join(append(begin("member"), test.frames...), "\n"))), cancel: func() {}}
		r, err := p.report(dir, binding, []string{key + thread, "not a session", key + other})
		if err != nil || left(r.Limits.FiveHour) != test.left || len(r.Costs) != len(test.costs) {
			t.Error(test.name, r, err)
		}
		for session, want := range test.costs {
			if got, asked := r.Costs[session]; !asked || fmt.Sprint(got) != fmt.Sprint(want) {
				t.Error(test.name, got, asked)
			}
		}
		if strings.Contains(out.String(), key) || strings.Contains(out.String(), "thread/start") || strings.Contains(out.String(), "thread/resume") {
			t.Error(test.name, "sent more than the question", out.String())
		}
	}
	for name, frames := range map[string][]string{
		"another account":                      {account(1, "other"), limits, account(3, "other")},
		"the account changed while it answers": begin("other"),
		"interrupted":                          {account(1, "member"), limits},
	} {
		p := &session{in: new(output), out: bufio.NewScanner(strings.NewReader(strings.Join(frames, "\n"))), cancel: func() {}}
		if r, err := p.report(dir, binding, []string{key + thread}); err == nil || r.Limits.reported() || len(r.Costs) != 0 {
			t.Error(name, r, err)
		}
	}
	noPlan := []string{account(1, "member"), `{"id":2,"error":{"code":-32000}}`, account(3, "member"), usage(4, thread, native), account(5, "member")}
	p := &session{in: new(output), out: bufio.NewScanner(strings.NewReader(strings.Join(noPlan, "\n"))), cancel: func() {}}
	if r, err := p.report(dir, binding, []string{key + thread}); err != nil || r.Limits.reported() || *r.Costs[key+thread] != (Cost{Micros: 120000}) {
		t.Error("an account without a plan", r, err)
	}
	if _, err := ReadUsage(t.Context(), "codex", dir, "", nil); err != accountChanged {
		t.Fatal("read an account without its binding", err)
	}
	for _, id := range []string{"cursor", "copilot", "antigravity", "other"} {
		if _, err := ReadUsage(t.Context(), id, dir, binding, nil); err == nil || ReportsUsage(id) {
			t.Fatal(id, err)
		}
	}
}

func TestIdentityIsTheSameInEveryProfile(t *testing.T) {
	const frames = `{"id":1,"result":{"account":{"type":"chatgpt","email":"dev@example.com","workspaceName":%q},"userId":"member"}}` + "\n" + `{"id":2,"result":{"data":[{"model":"example"}]}}`
	inspect := func(dir, workspace string) App {
		p := &session{in: new(output), out: bufio.NewScanner(strings.NewReader(fmt.Sprintf(frames, workspace))), cancel: func() {}}
		return inspectCodexSession(App{ID: "codex", Installed: true}, dir, p, CachedModels{})
	}
	dir := temp(t)
	own, local, other := inspect(dir, "One"), inspect(CLIProfile(dir), "One"), inspect(dir, "Two")
	if own.Identity == "" || own.Identity != local.Identity || own.Binding == local.Binding {
		t.Fatal("one account has two identities")
	}
	if own.Account != other.Account || own.Identity == other.Identity {
		t.Fatal("two workspaces share an identity")
	}
	wire, err := json.Marshal(own)
	if err != nil || strings.Contains(string(wire), own.Identity) {
		t.Fatal("the identity left the core")
	}
}
