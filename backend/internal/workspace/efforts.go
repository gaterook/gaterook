package workspace

import (
	"encoding/json"
	"slices"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

const (
	effortsKey = "agent-efforts-v1"
	maxEfforts = 500
)

// savedEffort is the level a person last chose for a model on one account. The
// binding keeps it apart from the app's other accounts and never reaches the
// renderer. A preference grants nothing: run.start checks the model and the
// level against the live catalog.
type savedEffort struct{ Binding, Model, Effort string }

// saveEffort runs under Service.mu. The core resolves the account, so the
// renderer can only name an app that is connected now.
func (s *Service) saveEffort(st *state, raw json.RawMessage) (any, error) {
	var p struct{ ID, Model, Effort string }
	if ipc.Decode(raw, &p) != nil || !agents.ValidPreference(p.ID, p.Model, p.Effort) {
		return nil, invalid
	}
	binding := st.Bindings[p.ID]
	if !st.Connected[p.ID] || binding == "" {
		return nil, denied
	}
	var list []savedEffort
	n, err := s.DB.Get(effortsKey, &list)
	if err != nil {
		return nil, err
	}
	list = slices.DeleteFunc(list, func(e savedEffort) bool { return e.Binding == binding && e.Model == p.Model })
	if p.Effort != "" {
		// Newest first, so the limit drops the choice left alone for longest.
		list = slices.Insert(list, 0, savedEffort{binding, p.Model, p.Effort})
	}
	return true, s.DB.Put(effortsKey, n, list[:min(len(list), maxEfforts)])
}

// savedEfforts returns the levels of the connected accounts by app and model.
// A damaged preference must not prevent opening the workspace.
func (s *Service) savedEfforts(st *state) map[string]map[string]string {
	saved := make(map[string]map[string]string)
	var list []savedEffort
	if _, err := s.DB.Get(effortsKey, &list); err != nil {
		return saved
	}
	for app, binding := range st.Bindings {
		if !st.Connected[app] {
			continue
		}
		for _, e := range list {
			if e.Binding != binding || !agents.ValidPreference(app, e.Model, e.Effort) {
				continue
			}
			if saved[app] == nil {
				saved[app] = make(map[string]string)
			}
			saved[app][e.Model] = e.Effort
		}
	}
	return saved
}
