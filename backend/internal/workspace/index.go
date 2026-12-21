package workspace

import (
	"context"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// Grants and file-name lists are sealed separately so listing permissions
// never loads a repository's paths. No index participates in an agent session.
type indexGrant struct {
	Root        folder
	Fingerprint string
}
type indexJob struct {
	cancel context.CancelFunc
}
type indexListing struct {
	Revision git.IndexRevision
	Paths    []string
}

const indexPermissions = "repository-index-grants"

func indexFolder(st *state, id string) (folder, bool) {
	f, ok := st.Roots[id]
	if id == "" || !ok || f.Path == "" || f.Identity == "" {
		return folder{}, false
	}
	return f, slices.ContainsFunc(st.Projects, func(p Project) bool { return slices.Contains(p.Folders, id) })
}

func (s *Service) indexStatus(st *state) map[string]bool {
	result := map[string]bool{}
	grants := map[string]indexGrant{}
	if _, err := s.DB.Get(indexPermissions, &grants); err != nil {
		return result
	}
	for id, g := range grants {
		if f, ok := indexFolder(st, id); ok && f == g.Root && g.Fingerprint != "" {
			result[id] = true
		}
	}
	return result
}

// Never hold the service lock across Git I/O. A disable cancels the reader,
// removes its permit and supersedes its job before acknowledging revocation.
func (s *Service) index(ctx context.Context, m string, raw []byte) (any, error) {
	var id, query string
	enable := m == "repository.index"
	if enable {
		var p struct {
			ID      string
			Enabled *bool
		}
		if ipc.Decode(raw, &p) != nil || p.ID == "" || p.Enabled == nil {
			return nil, invalid
		}
		id = p.ID
		if !*p.Enabled {
			return s.disableIndex(id)
		}
	} else {
		var p struct{ ID, Query string }
		if m != "repository.search" || ipc.Decode(raw, &p) != nil || p.ID == "" || utf8.RuneCountInString(p.Query) > 256 {
			return nil, invalid
		}
		id, query = p.ID, strings.ToLower(strings.TrimSpace(p.Query))
	}

	s.indexMu.Lock()
	st, _, err := s.read()
	grants := map[string]indexGrant{}
	if err == nil {
		_, err = s.DB.Get(indexPermissions, &grants)
	}
	if err != nil {
		s.indexMu.Unlock()
		return nil, err
	}
	f, ok := indexFolder(st, id)
	grant := grants[id]
	if !ok || !enable && (grant.Root != f || grant.Fingerprint == "") {
		s.indexMu.Unlock()
		return nil, denied
	}
	if s.indexing == nil {
		s.indexing = map[string]*indexJob{}
	}
	if prev := s.indexing[id]; prev != nil {
		prev.cancel()
	}
	ctx, cancel := context.WithCancel(ctx)
	job := &indexJob{cancel: cancel}
	s.indexing[id] = job
	s.indexMu.Unlock()
	defer func() {
		cancel()
		s.indexMu.Lock()
		defer s.indexMu.Unlock()
		if s.indexing[id] == job {
			delete(s.indexing, id)
		}
	}()

	pin, err := git.IndexHead(ctx, f.Path, f.Identity)
	if err != nil || ctx.Err() != nil || !enable && pin.Folder != grant.Fingerprint {
		return nil, stale
	}
	key := "repository-index/" + id
	var listing indexListing
	rev, err := s.DB.Get(key, &listing)
	if err != nil {
		return nil, err
	}
	refresh := enable || listing.Revision != pin
	if refresh {
		paths, err := git.CommittedPaths(ctx, f.Path, f.Identity, pin)
		if err != nil {
			return nil, stale
		}
		listing = indexListing{Revision: pin, Paths: paths}
	}
	results := []string{}
	if !enable {
		for _, path := range listing.Paths {
			if ctx.Err() != nil {
				return nil, stale
			}
			if strings.Contains(strings.ToLower(path), query) {
				results = append(results, path)
				if len(results) == 30 {
					break
				}
			}
		}
	}
	if after, err := git.IndexHead(ctx, f.Path, f.Identity); err != nil || after != pin {
		return nil, stale
	}
	s.indexMu.Lock()
	defer s.indexMu.Unlock()
	if s.indexing[id] != job || ctx.Err() != nil {
		return nil, stale
	}
	fresh, _, err := s.read()
	if err != nil {
		return nil, err
	}
	if current, ok := indexFolder(fresh, id); !ok || current != f {
		return nil, stale
	}
	grants = map[string]indexGrant{}
	version, err := s.DB.Get(indexPermissions, &grants)
	if err != nil || grants[id] != grant {
		return nil, stale
	}
	if refresh {
		if err := s.DB.Put(key, rev, listing); err != nil {
			return nil, err
		}
	}
	if enable {
		grants[id] = indexGrant{Root: f, Fingerprint: pin.Folder}
		if err := s.DB.Put(indexPermissions, version, grants); err != nil {
			return nil, err
		}
		return map[string]any{"enabled": true, "count": len(listing.Paths)}, nil
	}
	return results, nil
}

func (s *Service) disableIndex(id string) (any, error) {
	s.indexMu.Lock()
	defer s.indexMu.Unlock()
	if job := s.indexing[id]; job != nil {
		job.cancel()
		delete(s.indexing, id)
	}
	grants := map[string]indexGrant{}
	version, err := s.DB.Get(indexPermissions, &grants)
	if err != nil {
		return nil, err
	}
	if _, ok := grants[id]; ok {
		delete(grants, id)
		if err := s.DB.Put(indexPermissions, version, grants); err != nil {
			return nil, err
		}
	}
	return map[string]any{"enabled": false, "count": 0}, nil
}
