package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

func (s *Service) agentProfile() string {
	return filepath.Join(s.Root, "profiles", "codex")
}

// The picker can request one provider at a time. Only the native startup
// request can persist a default. Discovery never starts a browser.
func (s *Service) listAgents(ctx context.Context, raw json.RawMessage, startup bool) ([]agents.App, error) {
	var req struct{ ID json.RawMessage }
	if ipc.Decode(raw, &req) != nil || startup && req.ID == nil {
		return nil, invalid
	}
	var id string
	if req.ID != nil && (json.Unmarshal(req.ID, &id) != nil || !agents.Supported(id)) {
		return nil, invalid
	}
	before, _, err := s.read()
	if err != nil {
		return nil, err
	}
	cache := s.modelSnapshot()
	var apps []agents.App
	if id == "" {
		apps = agents.Discover(ctx, before.Bindings, cache, s.agentProfile())
	} else {
		apps = []agents.App{agents.DiscoverApp(ctx, id, before.Bindings[id], cache[id], s.agentProfile())}
	}
	return s.applyDiscovery(ctx, apps, startup, before.Bindings)
}

// refreshAgents brings GateRook's own copies of the connected apps up to date.
func (s *Service) refreshAgents() {
	st, _, err := s.read()
	if err != nil {
		return
	}
	var ids []string
	for id, connected := range st.Connected {
		if connected {
			ids = append(ids, id)
		}
	}
	agents.Refresh(s.Ctx, ids)
}

func (s *Service) applyDiscovery(ctx context.Context, apps []agents.App, startup bool, checked map[string]string) ([]agents.App, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	for i, app := range apps {
		// An explicit disconnect leaves a false entry. Never replace that
		// choice, a legacy binding or an account chosen while the scan ran.
		_, known := st.Connected[app.ID]
		if startup && !known && st.Bindings[app.ID] == "" && app.Ready && app.Installed &&
			app.Account != "" && app.Binding != "" && !app.CanSignIn && !app.Extra &&
			(app.ID == "codex" || app.Desktop) && agents.Supported(app.ID) {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			st.Connected[app.ID] = true
			st.Bindings[app.ID] = app.Binding
			if err := s.DB.Put("state", n, st); err != nil {
				return nil, err
			}
			s.jobs.Go(func() { agents.Keep(s.Ctx, app.ID) })
		}
		apps[i].Connected = st.Connected[app.ID]
		if apps[i].Connected && app.Ready && st.Bindings[app.ID] != app.Binding {
			apps[i].Reconnect = true
			apps[i].Reason = "Account changed. Reconnect to confirm this account."
		}
		if !apps[i].Connected {
			continue
		}
		if apps[i].Reconnect || app.CanSignIn {
			// An older scan cannot evict another account's newer choices.
			if checked[app.ID] == st.Bindings[app.ID] {
				s.forgetModels(app.ID)
			}
		} else if app.Ready && app.Binding == st.Bindings[app.ID] {
			s.rememberModels(app)
			s.noteAccount(st, app)
		}
	}
	return apps, nil
}

// Model discovery runs outside the workspace lock. Recheck the binding
// before returning a slow result so a disconnect cannot restore old choices.
func (s *Service) agentModels(ctx context.Context, id string, discover func(context.Context, string, string, ...string) agents.App) (agents.App, error) {
	st, _, err := s.read()
	if err != nil {
		return agents.App{}, err
	}
	binding := st.Bindings[id]
	if !st.Connected[id] || binding == "" {
		return agents.App{}, denied
	}
	// Share a slow runner probe across overlapping requests for this binding.
	probe, alreadyRunning := s.modelProbes.LoadOrStore(binding, sync.OnceValue(func() agents.App {
		app := discover(ctx, id, binding, s.agentProfile())
		if app.Opened != "" {
			opened := record{id, binding, app.Opened}
			s.disown(opened)
			s.forget([]record{opened})
		}
		return app
	}))
	if !alreadyRunning {
		defer s.modelProbes.Delete(binding)
	}
	app := probe.(func() agents.App)()
	if ctx.Err() != nil {
		return agents.App{}, ctx.Err()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, _, err = s.read()
	if err != nil {
		return agents.App{}, err
	}
	if !st.Connected[id] || st.Bindings[id] != binding || app.ID != id {
		return agents.App{}, stale
	}
	if app.CanSignIn || app.Reconnect || app.Binding != "" && (!app.Ready || app.Binding != binding) {
		s.forgetModels(id)
		return agents.App{}, stale
	}
	if !app.Ready || app.Binding == "" || len(app.Models) == 0 {
		return agents.App{}, errors.New("UNAVAILABLE")
	}
	app.Connected = true
	s.rememberModels(app)
	return app, nil
}

// An empty account is an explicit sign-in request. SignIn verifies the runner
// and signed-out state before launching the browser. Only a fresh inspection
// after it returns can supply the account to bind and display.
func connectAgent(ctx context.Context, id, expected, profile string,
	signIn func(context.Context, string, ...string) error,
	inspect func(context.Context, string, ...string) agents.App,
) (agents.App, error) {
	if ctx.Err() != nil {
		return agents.App{}, ctx.Err()
	}
	if expected == "" {
		err := signIn(ctx, id, profile)
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			return agents.App{}, errors.New("EXPIRED")
		case ctx.Err() != nil:
			return agents.App{}, ctx.Err()
		case errors.Is(err, agents.ErrSignInStale):
			return agents.App{}, stale
		case err != nil:
			return agents.App{}, errors.New("AUTH_REQUIRED")
		}
	}
	target := inspect(ctx, id, profile)
	if ctx.Err() != nil {
		return agents.App{}, ctx.Err()
	}
	if expected != "" && (!target.Ready || target.Account != expected) {
		return agents.App{}, stale
	}
	if target.ID != id || !target.Installed || (id != "codex" && !target.Desktop) {
		return agents.App{}, denied
	}
	if !target.Ready || target.Binding == "" || target.Account == "" {
		return agents.App{}, errors.New("ACCOUNT_UNVERIFIED")
	}
	return target, nil
}
