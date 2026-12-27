package workspace

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"slices"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/programs"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// withoutGit is the reason of a repository that a person added while this
// computer had no Git.
const withoutGit = "missing"

// branches is a repository as the window sees it.
type branches struct {
	git.Repository
	// Plain says why Git cannot be used in this folder. Agents then work in the
	// folder itself.
	Plain string `json:"plain,omitempty"`
}

// open looks at a folder that a person gave before. Another folder at the same
// path is refused.
func (f folder) open(ctx context.Context) (git.Folder, error) {
	found, err := git.Open(ctx, f.Path)
	switch {
	case err == nil && found.Is(f.Identity):
		return found, nil
	case err == programs.Missing("git") && found.Place == f.Identity:
		found.Reason = withoutGit
		return found, nil
	case err == nil || errors.Is(err, git.Guarded):
		return git.Folder{}, denied
	}
	return git.Folder{}, err
}

// known is the record of a folder after a look at it. A folder that has become a
// repository gets the identity that Git operations check.
func (f folder) known(found git.Folder) folder {
	f.Identity, f.Plain = found.Identity, found.Repository == nil
	return f
}

// plain tells whether the agent works in a folder without branches. There is
// nothing to compare, to merge or to publish.
func (c checkout) plain() bool { return c.Base == "" }

// gives tells whether the person still gives the folder of a checkout. A plain
// one is looked at on the disk, because it can have become a repository.
func (st *state) gives(c checkout, g grant) bool {
	f := st.Roots[c.ID]
	return g.Folder == c.ID && f.Path == g.Root && (c.plain() || g.Identity == "" || f.Identity == g.Identity)
}

// here tells whether a plain folder is still the one that a run started in.
func (g grant) here(ctx context.Context) bool {
	_, err := folder{Path: g.Root, Identity: g.Identity}.open(ctx)
	return err == nil && g.Directory == g.Root
}

// within tells whether path is dir or lies in it. It compares the folders
// themselves, because one folder can have paths that look different.
func within(path, dir string) bool {
	target, err := os.Stat(dir)
	for err == nil {
		if st, e := os.Stat(path); e == nil && os.SameFile(st, target) {
			return true
		}
		parent := filepath.Dir(path)
		if parent == path {
			break
		}
		path = parent
	}
	return false
}

// closed tells whether a folder has private data, so that no agent may work in
// the folder itself: what GateRook and GRAI keep, or what applications keep in
// the library of the person. Drives of cloud services appear there too, and hold
// documents. A repository in such a place was put there to be worked on.
func (s *Service) closed(f git.Folder) bool {
	dirs := s.private()
	home, err := os.UserHomeDir()
	if err != nil || len(dirs) == 0 {
		return true
	}
	library := filepath.Join(home, "Library")
	for _, dir := range append(dirs, library) {
		if within(dir, f.Root) {
			return true
		}
		if f.Repository == nil && within(f.Root, dir) &&
			!within(f.Root, filepath.Join(library, "Mobile Documents")) && !within(f.Root, filepath.Join(library, "CloudStorage")) {
			return true
		}
	}
	return false
}

// picked is a folder that the window can name from now on.
type picked struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Plain bool   `json:"plain,omitempty"`
}

// addFolder gives a folder to GateRook. It can be any folder. The person chose
// it in the window of the system, or dropped it on the window of GateRook.
func (s *Service) addFolder(ctx context.Context, raw []byte) (any, error) {
	var p struct {
		Path       string
		WithoutGit bool
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	found, err := git.Open(ctx, p.Path)
	if err != nil && (!p.WithoutGit || err != programs.Missing("git")) {
		return nil, explained(err)
	}
	// Work on a repository can go on in a copy of it, elsewhere.
	if found.Repository == nil && s.closed(found) {
		return nil, git.Guarded
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	id := rand.Text()
	for k, f := range st.Roots {
		if f.Path == found.Root && found.Is(f.Identity) {
			id = k
		}
	}
	f := folder{Path: found.Root, Name: filepath.Base(found.Root)}.known(found)
	st.Roots[id] = f
	return picked{id, f.Name, f.Plain}, s.DB.Put("state", n, st)
}

// explained keeps the errors that the window has words for. A path that is no
// folder is only refused.
func explained(err error) error {
	for _, e := range []error{git.Guarded, stale, programs.Missing("git"), context.Canceled} {
		if errors.Is(err, e) || err.Error() == e.Error() {
			return e
		}
	}
	return denied
}

// folderBranches reads the local branches, or the possible targets of a pull request.
func (s *Service) folderBranches(ctx context.Context, raw []byte) (any, error) {
	var p struct {
		ID   string
		Pull bool
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	st, _, err := s.read()
	if err != nil {
		return nil, err
	}
	f, ok := st.granted(p.ID)
	if !ok {
		return nil, denied
	}
	found, err := f.open(ctx)
	if err != nil {
		return nil, explained(err)
	}
	s.note(p.ID, f, found)
	if found.Repository == nil {
		return branches{git.Repository{Branches: []string{}, Heads: map[string]string{}}, found.Reason}, nil
	}
	if p.Pull {
		// A pull request can target a fetched branch without a local checkout.
		// GitHub verifies the actual branch and commit at preview and creation.
		remote, err := found.Repository.OriginBranches(ctx)
		if err != nil {
			return nil, explained(err)
		}
		names := append(found.Repository.Branches, remote...)
		names = slices.DeleteFunc(names, func(name string) bool { return !trackers.ValidPullBranch(name) })
		slices.Sort(names)
		return map[string][]string{"branches": slices.Compact(names)}, nil
	}
	return branches{*found.Repository, ""}, nil
}

// note keeps what a folder turned out to be, so that lists show it without a
// look at the disk.
func (s *Service) note(id string, was folder, found git.Folder) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, n, err := s.read()
	if now := was.known(found); err == nil && now != was && st.Roots[id] == was {
		st.Roots[id] = now
		_ = s.DB.Put("state", n, st)
	}
}
