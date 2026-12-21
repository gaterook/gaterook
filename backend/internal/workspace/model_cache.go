package workspace

import (
	"encoding/json"
	"maps"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

const modelCacheKey = "agent-models-v1"

// The encrypted cache has at most one immutable catalog per connected app.
// All mutations run under Service.mu, independently of the workspace revision.
type modelCache struct {
	catalogs map[string]agents.CachedModels
	revision int64
}

func (s *Service) restoreModels(st *state) {
	var data json.RawMessage
	rev, err := s.DB.Get(modelCacheKey, &data)
	s.models = modelCache{catalogs: make(map[string]agents.CachedModels), revision: rev}
	var stored map[string]agents.CachedModels
	if err != nil || rev == 0 || json.Unmarshal(data, &stored) != nil {
		// A damaged optional cache must not prevent opening the workspace.
		return
	}
	now := time.Now()
	for id, entry := range stored {
		if st.Connected[id] && entry.Valid(id, st.Bindings[id], now) {
			s.models.catalogs[id] = entry
		}
	}
}

func (s *Service) modelSnapshot() map[string]agents.CachedModels {
	s.mu.Lock()
	defer s.mu.Unlock()
	return maps.Clone(s.models.catalogs)
}

// This record is disposable. A failed write must neither interrupt a live
// connection nor change the time at which the current choices expire.
func (s *Service) persistModels() {
	if s.DB.Put(modelCacheKey, s.models.revision, s.models.catalogs) == nil {
		s.models.revision++
	}
}

func (s *Service) forgetModels(id string) {
	if _, ok := s.models.catalogs[id]; ok {
		delete(s.models.catalogs, id)
		s.persistModels()
	}
}

func (s *Service) rememberModels(app agents.App) {
	old := s.models.catalogs[app.ID]
	if old.Binding == app.Binding && old.ModelsCheckedAt >= app.ModelsCheckedAt {
		return
	}
	entry := app.CachedModels()
	if !app.Ready || app.Reconnect || !entry.Valid(app.ID, app.Binding, time.Now()) {
		return
	}
	s.models.catalogs[app.ID] = entry
	s.persistModels()
}

func (s *Service) addModelPreviews(snap map[string]any, st *state) {
	var previews []agents.App
	for id, entry := range s.models.catalogs {
		if preview, ok := entry.Preview(id, st.Bindings[id]); ok && st.Connected[id] {
			previews = append(previews, preview)
		}
	}
	if len(previews) == 0 {
		return
	}
	// Never crowd out the workspace state in a large startup response.
	snap["cachedModels"] = previews
	if data, err := json.Marshal(snap); err != nil || len(data) > ipc.MaxReplyBytes-256 {
		delete(snap, "cachedModels")
	}
}
