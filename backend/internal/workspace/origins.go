package workspace

import (
	"context"
	"sync"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// origins tells which github.com repository each folder comes from, so that a
// project can suggest its issues also when the folder has another name. This is
// only a hint: the connected account decides which issues can be read. A folder
// without one clear origin is left out, and so is one that now holds another
// repository than the developer picked.
func (s *Service) origins(ctx context.Context, raw []byte) (any, error) {
	var p struct{ IDs []string }
	if ipc.Decode(raw, &p) != nil || len(p.IDs) == 0 || len(p.IDs) > maxFolders {
		return nil, invalid
	}
	st, _, err := s.read()
	if err != nil {
		return nil, err
	}
	folders := make([]folder, len(p.IDs))
	for i, id := range p.IDs {
		var ok bool
		if folders[i], ok = st.granted(id); !ok {
			return nil, denied
		}
	}
	scopes := make([]string, len(folders))
	var jobs sync.WaitGroup
	for i, f := range folders {
		jobs.Go(func() {
			if _, err := git.IndexHead(ctx, f.Path, f.Identity); err == nil {
				scopes[i], _ = git.GitHubScope(ctx, f.Path)
			}
		})
	}
	jobs.Wait()
	found := map[string]string{}
	for i, scope := range scopes {
		if scope != "" {
			found[p.IDs[i]] = scope
		}
	}
	return found, ctx.Err()
}
