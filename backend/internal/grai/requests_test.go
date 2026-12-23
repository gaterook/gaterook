package grai

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

const (
	held      = "ap_0123456789abcdef01234567"
	statement = "UPDATE orders SET status = 'cancelled' WHERE id = 48213;"
	executor  = `{"total":1,"tools":[{"connectionId":"c1","connectionName":"orders-dev","connectorType":"postgres","env":"dev","endpointSlug":"default","toolName":"sql_execute","mode":"APPROVAL","nature":"MUTATION","inputSchema":{"type":"object"}}]}`
)

// card is what GRAI answers about a request, with the changes of a test.
func card(changes dict) dict {
	c := dict{
		"kind": "grai.approval-card", "requestKind": "tool_approval", "handle": held, "status": "pending",
		"tool": "sql_execute", "connection": "orders-dev", "environment": "dev", "endpoint": "default",
		"expiresAt": "2026-12-23T14:35:00Z", "serverTime": "2026-12-23T14:30:30Z",
		"reviewUrl": "http://127.0.0.1/approvals?id=" + held, "result": "secret",
		"request": dict{"language": "sql", "text": statement, "reviewable": true, "shownInFull": true, "hiddenChars": 0, "confusables": 0},
	}
	for name, value := range changes {
		c[name] = value
	}
	return c
}

func encoded(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

var execute = dict{"connection": "c1", "tool": "sql_execute", "arguments": dict{"sql": statement}}

// meet lets an agent call a tool that answers in the words of a pending approval,
// and returns the requests that the run gets to know about.
func meet(t *testing.T, handle string, answer func() (json.RawMessage, error)) []Request {
	t.Helper()
	var got []Request
	client := Client{Held: func(r Request) { got = append(got, r) }}
	text, err := client.dispatch(t.Context(), func(name string, args dict) (json.RawMessage, error) {
		switch name {
		case "find_tools":
			return []byte(executor), nil
		case "call_tool":
			return encoded(t, dict{"status": "pending_approval", "handle": handle, "reason": "Writes on orders-dev  require approval."}), nil
		case "approval_card":
			if !reflect.DeepEqual(args, dict{"handle": handle}) {
				t.Error("asked for something else", args)
			}
			return answer()
		}
		t.Error("unexpected call", name)
		return nil, denied
	}, "one", "call_tool", execute)
	var told struct{ Handle string }
	if err != nil || json.Unmarshal([]byte(text), &told) != nil || told.Handle != handle {
		t.Fatal("the agent lost its answer", text, err)
	}
	return got
}

func TestHeldRequestShowsTheExactAction(t *testing.T) {
	before := time.Now()
	got := meet(t, held, func() (json.RawMessage, error) { return encoded(t, card(nil)), nil })
	if len(got) != 1 {
		t.Fatal(got)
	}
	r := got[0]
	// GRAI's clock can differ from the one of this process. The time left is the same.
	if left := r.Deadline.Sub(before); left < 268*time.Second || left > 272*time.Second {
		t.Error("deadline", left)
	}
	if r.Handle != held || r.Text != statement || r.Language != "sql" || r.Tool != "sql_execute" ||
		r.Connection != "orders-dev" || r.Environment != "dev" || r.Endpoint != "default" ||
		r.Policy != "Writes on orders-dev require approval." || !r.Change || r.Partial || r.Unusual || r.Altered {
		t.Errorf("%+v", r)
	}
	if text := string(encoded(t, r)); strings.Contains(text, "secret") || strings.Contains(text, "127.0.0.1") {
		t.Error("keeps an address or a result", text)
	}
}

// A connected service can answer with the words of GRAI. Without a request of GRAI
// for the same tool of the same connection nothing waits for the developer.
func TestImitatedApprovalIsNoRequest(t *testing.T) {
	for name, answer := range map[string]func() (json.RawMessage, error){
		"unknown to GRAI":    func() (json.RawMessage, error) { return nil, denied },
		"another request":    func() (json.RawMessage, error) { return encoded(t, card(dict{"handle": "ap_other"})), nil },
		"another tool":       func() (json.RawMessage, error) { return encoded(t, card(dict{"tool": "sql_query"})), nil },
		"another connection": func() (json.RawMessage, error) { return encoded(t, card(dict{"connection": "orders-prod"})), nil },
		"another kind":       func() (json.RawMessage, error) { return encoded(t, card(dict{"requestKind": "change_request"})), nil },
		"made-up place":      func() (json.RawMessage, error) { return encoded(t, card(dict{"environment": "<b>"})), nil },
		"no card":            func() (json.RawMessage, error) { return []byte(`["ok"]`), nil },
	} {
		if got := meet(t, held, answer); len(got) != 0 {
			t.Error(name, got)
		}
	}
	for _, handle := range []string{"cr_1", "ap_", "ap_1&open=2", "ap_../console", "ap_" + strings.Repeat("a", 126), "https://example.com"} {
		if got := meet(t, handle, func() (json.RawMessage, error) {
			t.Error("asked about", handle)
			return nil, denied
		}); len(got) != 0 {
			t.Error(handle, got)
		}
	}
}

func TestHeldRequestSaysWhatItCannotShow(t *testing.T) {
	request := func(changes dict) dict {
		r := dict{"language": "sql", "text": statement, "shownInFull": true}
		for name, value := range changes {
			r[name] = value
		}
		return dict{"request": r}
	}
	for name, c := range map[string]struct {
		card dict
		want Request
	}{
		"cut":        {request(dict{"shownInFull": false}), Request{Partial: true}},
		"masked":     {request(dict{"masked": 2}), Request{Partial: true}},
		"too long":   {request(dict{"text": strings.Repeat("é", maxText)}), Request{Partial: true}},
		"hidden":     {request(dict{"hiddenChars": 1}), Request{Unusual: true}},
		"look-alike": {request(dict{"confusables": 3}), Request{Unusual: true}},
		"tampered":   {dict{"tampered": true, "tool": "", "connection": "", "environment": "", "expiresAt": "", "serverTime": ""}, Request{Altered: true}},
	} {
		got := meet(t, held, func() (json.RawMessage, error) { return encoded(t, card(c.card)), nil })
		if len(got) != 1 {
			t.Error(name, got)
			continue
		}
		r := got[0]
		if r.Partial != c.want.Partial || r.Unusual != c.want.Unusual || r.Altered != c.want.Altered || len(r.Text) > maxText {
			t.Errorf("%s: %+v", name, r)
		}
		if r.Altered && (r.Text != "" || !r.Deadline.IsZero() || r.Connection != "orders-dev" || r.Tool != "sql_execute") {
			t.Errorf("%s trusts the changed record: %+v", name, r)
		}
	}
	// GRAI went away right after it took the request. It still holds it.
	if got := meet(t, held, func() (json.RawMessage, error) { return nil, unavailable }); len(got) != 1 || !got[0].Partial || got[0].Text != "" || got[0].Connection != "orders-dev" {
		t.Error(got)
	}
	// Times that make no sense give no deadline.
	for _, changes := range []dict{{"expiresAt": "soon"}, {"serverTime": ""}, {"serverTime": "2026-12-23T14:40:00Z"}, {"expiresAt": "2036-12-23T14:35:00Z"}} {
		if got := meet(t, held, func() (json.RawMessage, error) { return encoded(t, card(changes)), nil }); len(got) != 1 || !got[0].Deadline.IsZero() {
			t.Error(changes, got)
		}
	}
	// Reading data is no change of it.
	read := binding{ID: "c1", Tool: "sql_execute", Name: "orders-dev", Environment: "dev"}
	if r, ok := described(func(string, dict) (json.RawMessage, error) { return encoded(t, card(nil)), nil }, held, "", read, time.Now()); !ok || r.Change {
		t.Error(r, ok)
	}
}

func TestAgentWaitsForADecision(t *testing.T) {
	var waits []any
	state := "pending"
	invoke := func(name string, args dict) (json.RawMessage, error) {
		switch name {
		case "find_tools":
			return []byte(executor), nil
		case "call_tool":
			return encoded(t, dict{"status": "pending_approval", "handle": held}), nil
		case "approval_card":
			if len(args) != 1 {
				t.Error("card with", args)
			}
			return encoded(t, card(nil)), nil
		}
		waits = append(waits, args["wait_seconds"])
		return encoded(t, dict{"handle": held, "status": state}), nil
	}
	type news struct{ handle, state string }
	var heard []news
	listener := func(handle, state string) { heard = append(heard, news{handle, state}) }
	first := Client{Held: func(Request) {}, Heard: listener}
	if _, err := first.dispatch(t.Context(), invoke, "one", "call_tool", execute); err != nil {
		t.Fatal(err)
	}
	for _, wait := range []any{json.Number("20"), json.Number("300"), json.Number("-4"), json.Number("1.5"), "30", nil} {
		args := dict{"handle": held, "decision": "approve"}
		if wait != nil {
			args["wait_seconds"] = wait
		}
		if _, err := first.dispatch(t.Context(), invoke, "one", "approval_status", args); err != nil {
			t.Fatal(wait, err)
		}
	}
	if !slices.Equal(waits, []any{20, 30, nil, nil, nil, nil}) {
		t.Error("waits", waits)
	}
	if _, err := first.dispatch(t.Context(), invoke, "one", "approval_card", dict{"handle": held, "wait_seconds": json.Number("30")}); err != nil {
		t.Error(err)
	}

	// The developer turns the approvals of this tool off while the request waits. That
	// is no other tool. A new description of it is.
	bypassed := strings.Replace(executor, `"mode":"APPROVAL"`, `"mode":"BYPASS","requiresApproval":false,"tempBypassUntil":1798036500000`, 1)
	for described, readable := range map[string]bool{
		bypassed: true,
		strings.Replace(bypassed, `"env":"dev"`, `"env":"prod"`, 1):                                     false,
		strings.Replace(bypassed, `"inputSchema":{"type":"object"}`, `"inputSchema":{"type":"any"}`, 1): false,
		strings.Replace(executor, `"mode":"APPROVAL"`, `"mode":"OFF"`, 1):                               false,
	} {
		for _, name := range []string{"approval_status", "approval_card"} {
			looks := 0
			changed := func(name string, args dict) (json.RawMessage, error) {
				if name == "find_tools" {
					// The first look happens before the change.
					if looks++; looks > 1 {
						return []byte(described), nil
					}
				}
				return invoke(name, args)
			}
			if _, err := first.dispatch(t.Context(), changed, "one", name, dict{"handle": held}); (err == nil) != readable {
				t.Error(name, "during a change", readable, err)
			}
			if _, err := first.dispatch(t.Context(), changed, "one", name, dict{"handle": held}); (err == nil) != readable {
				t.Error(name, "after a change", readable, err)
			}
		}
	}

	// Another turn knows the request only when the run hands it over.
	heard = nil
	source := binding{ID: "c1", Tool: "sql_execute", Instance: "one"}
	source, err := identity(invoke, source.ID, source.Tool, source.Instance)
	if err != nil {
		t.Fatal(err)
	}
	next := Client{Heard: listener}
	check := dict{"handle": held}
	if _, err := next.dispatch(t.Context(), invoke, "one", "approval_status", check); err == nil {
		t.Error("read a request of another turn")
	}
	next.Resume(Request{Handle: held, Source: source})
	state = "COMPLETED"
	if _, err := next.dispatch(t.Context(), invoke, "one", "approval_status", check); err != nil {
		t.Error(err)
	}
	if _, err := next.dispatch(t.Context(), invoke, "two", "approval_status", check); err == nil {
		t.Error("read it from another daemon")
	}
	if !slices.Equal(heard, []news{{held, Completed}}) {
		t.Error(heard)
	}
}

// watched follows a request against the answers of a test. An empty answer is one
// that GRAI could not give.
func watched(t *testing.T, r Request, connected func(int) bool, answer func(call int) (string, time.Duration)) (states []string, took time.Duration) {
	t.Helper()
	began, calls, links, open := time.Now(), 0, 0, 0
	follow(t.Context(), r, func() (invoke, func()) {
		links++
		if !connected(links) {
			return nil, nil
		}
		open++
		return func(name string, args dict) (json.RawMessage, error) {
			if name != "approval_status" || !reflect.DeepEqual(args, dict{"handle": held, "wait_seconds": 30}) {
				t.Error(name, args)
			}
			calls++
			state, wait := answer(calls)
			time.Sleep(wait)
			if state == "" {
				return nil, unavailable
			}
			return encoded(t, dict{"handle": held, "status": state, "result": "secret"}), nil
		}, func() { open-- }
	}, func(state string) { states = append(states, state) })
	if open != 0 {
		t.Error("left a connection open")
	}
	return states, time.Since(began)
}

func TestFollowReportsWhatGraiRecorded(t *testing.T) {
	always := func(int) bool { return true }
	synctest.Test(t, func(t *testing.T) {
		// GRAI restarts while the request waits and comes back with its record.
		states, _ := watched(t, Request{Handle: held}, func(link int) bool { return link != 2 }, func(call int) (string, time.Duration) {
			switch call {
			case 1:
				return "pending", 30 * time.Second
			case 2:
				return "", 0
			case 3:
				return "RUNNING", 4 * time.Second
			}
			return "completed", 2 * time.Second
		})
		if !slices.Equal(states, []string{Running, Completed}) {
			t.Error(states)
		}
	})
	for _, end := range []string{Failed, Rejected, Expired, Cancelled} {
		synctest.Test(t, func(t *testing.T) {
			if states, _ := watched(t, Request{Handle: held}, always, func(int) (string, time.Duration) { return end, 0 }); !slices.Equal(states, []string{end}) {
				t.Error(end, states)
			}
		})
	}
	synctest.Test(t, func(t *testing.T) {
		// An answer that says nothing new comes at most every few seconds.
		calls := 0
		_, took := watched(t, Request{Handle: held}, always, func(call int) (string, time.Duration) {
			if calls = call; call < 10 {
				return "pending", 0
			}
			return "expired", 0
		})
		if took < 20*time.Second || calls != 10 {
			t.Error("asked without a break", calls, took)
		}
	})
}

func TestFollowGivesUpOnlyWhenNothingCanWait(t *testing.T) {
	never := func(int) bool { return false }
	silent := func(int) (string, time.Duration) { return "", 0 }
	synctest.Test(t, func(t *testing.T) {
		if states, took := watched(t, Request{Handle: held}, never, silent); !slices.Equal(states, []string{Unknown}) || took < outOfReach || took > outOfReach+time.Minute {
			t.Error(states, took)
		}
		// The developer can still decide until the deadline.
		r := Request{Handle: held, Deadline: time.Now().Add(10 * time.Minute)}
		if states, took := watched(t, r, never, silent); !slices.Equal(states, []string{Unknown}) || took < 10*time.Minute {
			t.Error(states, took)
		}
		// Once GRAI runs the action, the deadline says nothing any more.
		r.Deadline = time.Now().Add(10 * time.Minute)
		if states, took := watched(t, r, func(link int) bool { return link == 1 }, func(call int) (string, time.Duration) {
			if call == 1 {
				return "running", 0
			}
			return "", 0
		}); !slices.Equal(states, []string{Running, Unknown}) || took > 5*time.Minute {
			t.Error(states, took)
		}
		// Words of another request or of no known state decide nothing.
		if states, _ := watched(t, Request{Handle: held}, func(int) bool { return true }, func(int) (string, time.Duration) { return "approved", 0 }); !slices.Equal(states, []string{Unknown}) {
			t.Error(states)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		var states []string
		done := make(chan struct{})
		go func() {
			defer close(done)
			follow(ctx, Request{Handle: held}, func() (invoke, func()) { return nil, nil }, func(state string) { states = append(states, state) })
		}()
		time.Sleep(time.Minute)
		stop()
		<-done
		if len(states) != 0 {
			t.Error("reported after its run was gone", states)
		}
	})
	if stateOf([]byte(`{"handle":"ap_other","status":"completed"}`), held) != "" || stateOf([]byte(`["completed"]`), held) != "" {
		t.Error("took the state of something else")
	}
}
