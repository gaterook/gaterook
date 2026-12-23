package grai

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Request is an action that GRAI holds until the developer decides. GRAI alone
// approves it, runs it and knows how it ended. The handle and the source stay in
// the core.
type Request struct {
	Handle string
	Source binding
	// What the developer is asked about, in the words of GRAI.
	Connection, Environment, Endpoint, Tool string
	Policy, Language, Text                  string
	// The action changes data.
	Change bool `json:",omitempty"`
	// GRAI shows more of the action than Text has.
	Partial bool `json:",omitempty"`
	// Text has characters that can look like others or that cannot be seen.
	Unusual bool `json:",omitempty"`
	// GRAI's record of the request no longer matches its signature. It can only be
	// declined.
	Altered bool `json:",omitempty"`
	// When GRAI declines on its own, by the clock of this computer. Zero when
	// GRAI didn't say.
	Deadline time.Time `json:",omitzero"`
}

// Valid tells whether the handle can stand in the address of GRAI's page.
func (r Request) Valid() bool { return handles.MatchString(r.Handle) }

// Every state that GRAI can report for a request.
const (
	Pending   = "pending"
	Running   = "running" // Approved. GRAI runs it now.
	Completed = "completed"
	Failed    = "failed"
	Rejected  = "rejected"
	Expired   = "expired"
	Cancelled = "cancelled"
	// Nobody could learn how the request ended.
	Unknown = "unknown"
)

var (
	handles      = regexp.MustCompile(`^ap_[A-Za-z0-9_-]{1,125}$`)
	environments = regexp.MustCompile(`^(?:dev|stage|prod)$`)
)

// maxText is as much of an action as GRAI's card holds.
const maxText = 20_000

// ended tells whether GRAI has nothing more to say about a request.
func ended(state string) bool {
	switch state {
	case Completed, Failed, Rejected, Expired, Cancelled:
		return true
	}
	return false
}

// described reads what GRAI shows of a request that a call has just met. A service
// can answer in the words of GRAI, so the request counts only when GRAI itself has
// it, for the same tool of the same connection.
func described(call invoke, handle, policy string, source binding, now time.Time) (Request, bool) {
	r := Request{
		Handle: handle, Source: source,
		Connection: source.Name, Environment: source.Environment, Endpoint: "default", Tool: source.Tool,
		Policy: brief(policy, 300),
	}
	if !r.Valid() {
		return r, false
	}
	raw, err := call("approval_card", dict{"handle": handle})
	if errors.Is(err, unavailable) {
		// GRAI holds the request all the same, and its page has the action.
		r.Partial = true
		return r, true
	}
	var card struct {
		Handle, Tool, Connection, Environment, Endpoint string
		RequestKind, ExpiresAt, ServerTime              string
		Tampered                                        bool
		Request                                         struct {
			Language, Text                   string
			ShownInFull                      bool
			Masked, HiddenChars, Confusables int
		}
	}
	if err != nil || json.Unmarshal(raw, &card) != nil || card.Handle != handle {
		return r, false
	}
	if card.Tampered {
		// Not even the names in this record can be trusted.
		r.Altered = true
		return r, true
	}
	if card.RequestKind != "tool_approval" || card.Tool != source.Tool || card.Connection != source.Name || !environments.MatchString(card.Environment) {
		return r, false
	}
	r.Environment, r.Endpoint = card.Environment, brief(card.Endpoint, 100)
	r.Language, r.Text = strings.ToLower(brief(card.Request.Language, 40)), card.Request.Text
	r.Change = r.Language == "sql" && source.Mutates
	r.Partial = !card.Request.ShownInFull || card.Request.Masked > 0
	if len(r.Text) > maxText {
		r.Text, r.Partial = strings.ToValidUTF8(r.Text[:maxText], ""), true
	}
	r.Unusual = card.Request.HiddenChars > 0 || card.Request.Confusables > 0
	expires, err := time.Parse(time.RFC3339, card.ExpiresAt)
	clock, failed := time.Parse(time.RFC3339, card.ServerTime)
	// Only the time that is left counts, whatever GRAI's clock says.
	if left := expires.Sub(clock); err == nil && failed == nil && left > 0 && left <= 24*time.Hour {
		r.Deadline = now.Add(left).UTC().Truncate(time.Second)
	}
	return r, true
}

// brief keeps a line of GRAI short enough for a card, without characters that could
// disguise it.
func brief(text string, limit int) string {
	text = strings.Join(strings.FieldsFunc(text, func(c rune) bool {
		return unicode.IsSpace(c) || unicode.IsControl(c) || unicode.In(c, unicode.Cf)
	}), " ")
	if utf8.RuneCountInString(text) > limit {
		text = string([]rune(text)[:limit]) + "…"
	}
	return text
}

// stateOf reads the state in an answer of approval_status. An altered request
// answers with its card, which has the state as well.
func stateOf(raw json.RawMessage, handle string) string {
	var answer struct{ Handle, Status string }
	if json.Unmarshal(raw, &answer) != nil || answer.Handle != handle {
		return ""
	}
	state := strings.ToLower(answer.Status)
	if state != Pending && state != Running && !ended(state) {
		return ""
	}
	return state
}

const (
	// GRAI answers a question about a request after this many seconds at the latest.
	statusWait = 30
	// How long GRAI can be out of reach before nobody knows how a request ended.
	outOfReach = 2 * time.Minute
)

// Follow reports every new state of a request until it has ended. The outcome
// comes from GRAI's record alone. Unknown is the last word when GRAI stays out of
// reach and the request can no longer wait for a decision.
func Follow(ctx context.Context, profile string, r Request, report func(state string)) {
	follow(ctx, r, func() (invoke, func()) {
		link, cut := context.WithCancel(ctx)
		p, _ := open(link, false, profile)
		if p == nil {
			cut()
			return nil, nil
		}
		return func(tool string, args dict) (json.RawMessage, error) {
			// GRAI answers in time, or this connection is of no use any more.
			timer := time.AfterFunc((statusWait+15)*time.Second, cut)
			defer timer.Stop()
			return p.call(tool, args)
		}, func() { cut(); p.close() }
	}, report)
}

func follow(ctx context.Context, r Request, connect func() (invoke, func()), report func(string)) {
	const shortest, longest = 3 * time.Second, 20 * time.Second
	last, heard, deadline, rest := Pending, time.Now(), r.Deadline, shortest
	pause := func(d time.Duration) {
		select {
		case <-ctx.Done():
		case <-time.After(d):
		}
	}
	// watch asks on one connection for as long as it answers.
	watch := func(call invoke) (done bool) {
		for ctx.Err() == nil {
			asked := time.Now()
			raw, err := call("approval_status", dict{"handle": r.Handle, "wait_seconds": statusWait})
			state := ""
			if err == nil {
				state = stateOf(raw, r.Handle)
			}
			if state == "" || ctx.Err() != nil {
				return false
			}
			heard, rest = time.Now(), shortest
			switch {
			case state != last:
				// A decision is made, so nothing waits for the deadline any more.
				last, deadline = state, time.Time{}
				report(state)
			case heard.Sub(asked) < time.Second:
				// GRAI didn't wait. Never ask it without a break.
				pause(shortest)
			}
			if ended(state) {
				return true
			}
		}
		return false
	}
	for ctx.Err() == nil {
		if call, leave := connect(); call != nil {
			done := watch(call)
			leave()
			if done {
				return
			}
		}
		if now := time.Now(); ctx.Err() == nil && now.Sub(heard) > outOfReach && now.After(deadline) {
			report(Unknown)
			return
		}
		// Each attempt starts the CLI, so a GRAI that stays away gets fewer of them.
		pause(rest)
		rest = min(2*rest, longest)
	}
}
