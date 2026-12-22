package workspace

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

const accountsKey = "agent-accounts-v1"

// limit is what a plan window had left when the account reported it.
type limit struct {
	Left int `json:"left"`
	// Reset is missing when the provider does not say when the window ends.
	Reset   time.Time `json:"reset,omitzero"`
	Checked time.Time `json:"checked"`
}

// limits holds the windows on their own. A missing one was not reported.
type limits struct {
	FiveHour *limit `json:"fiveHour,omitempty"`
	Weekly   *limit `json:"weekly,omitempty"`
}

// renew replaces an earlier reading. A report that leaves the window out clears
// nothing.
func (l *limit) renew(reported *agents.Limit, read time.Time) *limit {
	if reported == nil || l != nil && (l.Checked.After(read) || l.Left == reported.Left && l.Reset.Equal(reported.Reset) && read.Sub(l.Checked) < usagePause) {
		return l
	}
	return &limit{reported.Left, reported.Reset.UTC(), read}
}

// live drops a reading once its window has ended. Nobody knows what the next
// one has left before the account reports it.
func (l *limit) live(length time.Duration, now time.Time) *limit {
	if l == nil {
		return nil
	}
	end := l.Reset
	if end.IsZero() {
		end = l.Checked.Add(length)
	}
	if !now.Before(end) {
		return nil
	}
	return l
}

// account remembers whose run it was after the app has changed its account.
// The binding and the identity stay in this encrypted record.
type account struct {
	Binding, Identity, Agent, Name string
	Limits                         limits
}

// id names an account for the window. It leads back to nothing.
func (a account) id() string {
	key := a.Identity
	if key == "" {
		key = a.Binding
	}
	sum := sha256.Sum256([]byte("usage\x00" + key))
	return hex.EncodeToString(sum[:8])
}

type accountView struct {
	ID    string `json:"id"`
	Agent string `json:"agent"`
	// Name is empty for an account that was in use before names were kept.
	Name      string `json:"name,omitempty"`
	Connected bool   `json:"connected,omitempty"`
	Limits    limits `json:"limits"`
}

// uses tells whether anything still shows the account.
func (st *state) uses(binding string) bool {
	for _, current := range st.Bindings {
		if current == binding {
			return true
		}
	}
	return slices.ContainsFunc(st.Runs, func(r run) bool {
		return r.Binding == binding || r.NextBinding == binding || slices.ContainsFunc(r.Parts, func(p part) bool { return p.Binding == binding })
	})
}

func (s *Service) accounts() ([]account, int64) {
	var data json.RawMessage
	var list []account
	n, err := s.DB.Get(accountsKey, &data)
	if err != nil || json.Unmarshal(data, &list) != nil {
		// A damaged record must not prevent opening the workspace.
		return nil, n
	}
	return list, n
}

// editAccounts runs under Service.mu and forgets the accounts that nothing
// shows any more. The record is disposable, so a failed write stops nothing.
func (s *Service) editAccounts(st *state, change func([]account) []account) {
	list, n := s.accounts()
	next := change(slices.Clone(list))
	next = slices.DeleteFunc(next, func(a account) bool { return !st.uses(a.Binding) })
	if !reflect.DeepEqual(list, next) {
		s.DB.Put(accountsKey, n, next)
	}
}

func entry(list []account, agent, binding string) ([]account, int) {
	i := slices.IndexFunc(list, func(a account) bool { return a.Binding == binding })
	if i < 0 {
		list, i = append(list, account{Binding: binding, Agent: agent}), len(list)
	}
	return list, i
}

// noteAccount keeps the verified name of a connected account.
func (s *Service) noteAccount(st *state, app agents.App) {
	s.editAccounts(st, func(list []account) []account {
		list, i := entry(list, app.ID, app.Binding)
		list[i].Identity, list[i].Name = app.Identity, app.Account
		// The account can be signed in to another profile, with the same plan.
		for _, other := range list {
			if other.Identity == app.Identity && app.Identity != "" && list[i].Limits == (limits{}) {
				list[i].Limits = other.Limits
			}
		}
		return list
	})
}

// noteLimits keeps what an account reported about its plan. A slow answer can
// come after a later one, so it counts for the moment of the question.
func (s *Service) noteLimits(st *state, agent, binding string, reported agents.Limits, read time.Time) {
	s.editAccounts(st, func(list []account) []account {
		list, i := entry(list, agent, binding)
		for j := range list {
			a := &list[j]
			if i == j || a.Identity != "" && a.Identity == list[i].Identity {
				a.Limits = limits{a.Limits.FiveHour.renew(reported.FiveHour, read), a.Limits.Weekly.renew(reported.Weekly, read)}
			}
		}
		return list
	})
}

// reported takes the limits that came with a turn.
func (s *Service) reported(agent, binding string, l agents.Limits) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st, _, err := s.read(); err == nil && st.Connected[agent] && st.Bindings[agent] == binding {
		s.noteLimits(st, agent, binding, l, time.Now().UTC())
	}
}

// accountViews lists the accounts of the runs and of the connected apps. The
// second result gives the id behind each binding. Only a connected account
// shows its limits.
func (s *Service) accountViews(st *state) ([]accountView, map[string]string) {
	list, _ := s.accounts()
	for _, agent := range slices.Sorted(maps.Keys(st.Bindings)) {
		list, _ = entry(list, agent, st.Bindings[agent])
	}
	for _, r := range st.Runs {
		for _, p := range r.Parts {
			list, _ = entry(list, p.Agent, p.Binding)
		}
		list, _ = entry(list, r.Agent, r.Binding)
		if r.Next != nil {
			list, _ = entry(list, r.Next.Agent, r.NextBinding)
		}
	}
	now := time.Now()
	views, ids := []accountView{}, map[string]string{}
	for _, a := range list {
		if a.Binding == "" || !st.uses(a.Binding) {
			continue
		}
		id := a.id()
		ids[a.Binding] = id
		i := slices.IndexFunc(views, func(v accountView) bool { return v.ID == id })
		if i < 0 {
			views, i = append(views, accountView{ID: id, Agent: a.Agent, Name: a.Name}), len(views)
		}
		if st.Connected[a.Agent] && st.Bindings[a.Agent] == a.Binding {
			views[i].Connected = true
			views[i].Limits = limits{a.Limits.FiveHour.live(5*time.Hour, now), a.Limits.Weekly.live(7*24*time.Hour, now)}
		}
	}
	return views, ids
}
