package workspace

import (
	"cmp"
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// An agent can list all trusted folders at once.
const maxTrusted = 100

// knownFolder describes a folder to the developer, who decides by its place.
type knownFolder struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Place string `json:"place"`
	Plain bool   `json:"plain,omitempty"`
	// Trusted is left out until the developer has answered.
	Trusted  *bool    `json:"trusted,omitempty"`
	Projects []string `json:"projects"`
}

// folders describes the named folders. Without names it describes those of the
// projects and those with an answer, which the developer can change.
func (s *Service) folders(raw []byte) (any, error) {
	var p struct{ IDs []string }
	if ipc.Decode(raw, &p) != nil || len(p.IDs) > maxFolders {
		return nil, invalid
	}
	st, _, err := s.read()
	if err != nil {
		return nil, err
	}
	ids := p.IDs
	if len(ids) == 0 {
		for id := range st.Roots {
			_, project := indexFolder(st, id)
			if _, answered := st.Trusted[id]; project || answered {
				ids = append(ids, id)
			}
		}
	}
	list := []knownFolder{}
	for _, id := range ids {
		f, ok := st.granted(id)
		if !ok {
			return nil, denied
		}
		known := knownFolder{ID: id, Name: plain(f.Name), Place: plain(short(f.Path)), Plain: f.Plain, Projects: []string{}}
		if answer, ok := st.Trusted[id]; ok {
			known.Trusted = &answer
		}
		for _, pr := range st.Projects {
			if slices.Contains(pr.Folders, id) {
				known.Projects = append(known.Projects, pr.Name)
			}
		}
		list = append(list, known)
	}
	slices.SortFunc(list, func(a, b knownFolder) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)), strings.Compare(a.Place, b.Place), strings.Compare(a.ID, b.ID))
	})
	return list, nil
}

// trust records whether the agents of every run may reach a folder. The desktop
// lets the page trust one only with a click of the developer.
func (s *Service) trust(ctx context.Context, raw []byte) (any, error) {
	var p struct {
		ID      string
		Trusted *bool
	}
	if ipc.Decode(raw, &p) != nil || p.Trusted == nil {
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
	if *p.Trusted {
		if err := s.shareable(ctx, f); err != nil {
			return nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	st, n, err := s.read()
	if err != nil {
		return nil, err
	}
	if now, ok := st.granted(p.ID); !ok || now != f {
		return nil, stale
	}
	if *p.Trusted && !st.Trusted[p.ID] {
		count := 0
		for _, answer := range st.Trusted {
			if answer {
				count++
			}
		}
		if count >= maxTrusted {
			return nil, errors.New("LIMIT")
		}
	}
	st.Trusted[p.ID] = *p.Trusted
	return true, s.DB.Put("state", n, st)
}

// shareable checks a folder before the agents of other runs get it. It must still
// be the one that the developer chose, with the same repository if it had one, and
// no part of what GateRook, GRAI or another application keeps for itself. A
// repository can have such data inside, like the checkout of GateRook with its
// development build. The file tools of agents stay out of that part. The home
// folder has too much of it to be given as a whole.
func (s *Service) shareable(ctx context.Context, f folder) error {
	private := s.private()
	home, err := os.UserHomeDir()
	if err == nil {
		home, err = filepath.EvalSymlinks(home)
	}
	if err != nil || len(private) == 0 || within(home, f.Path) {
		return denied
	}
	for _, dir := range private {
		if _, err := os.Stat(dir); err != nil && !os.IsNotExist(err) || within(f.Path, dir) {
			return denied
		}
	}
	// A repository needs no look at its files.
	if _, err := git.IndexHead(ctx, f.Path, f.Identity); err == nil {
		return nil
	}
	switch found, err := f.open(ctx); {
	case err == programs.Missing("git"):
		return err
	case err != nil:
		return stale
	case s.closed(found):
		return denied
	}
	return nil
}

// useTrusted lists what the agent of one turn can reach outside its run: the
// folders that the developer trusts at this moment.
func (s *Service) useTrusted(job context.Context, r run, t *turn) func() []agents.TrustedFolder {
	return func() []agents.TrustedFolder {
		s.mu.Lock()
		defer s.mu.Unlock()
		st, _, own := s.live(job, &r, t)
		if own == nil {
			return nil
		}
		own.normalize()
		list, paths := []agents.TrustedFolder{}, []string{}
		for _, id := range slices.Sorted(maps.Keys(st.Trusted)) {
			f, ok := st.granted(id)
			if !ok || !st.Trusted[id] || slices.ContainsFunc(own.Grants, func(g grant) bool { return g.Folder == id }) {
				continue
			}
			list = append(list, agents.TrustedFolder{ID: id, Place: func(ctx context.Context) (string, error) {
				return f.Path, s.shareable(ctx, f)
			}})
			paths = append(paths, f.Path)
		}
		// The names also tell them apart from the folders of the run.
		for _, g := range own.Grants {
			paths = append(paths, g.Root)
		}
		for i, name := range titles(paths)[:len(list)] {
			list[i].Name = plain(name)
		}
		slices.SortFunc(list, func(a, b agents.TrustedFolder) int {
			return cmp.Or(strings.Compare(a.Name, b.Name), strings.Compare(a.ID, b.ID))
		})
		return list
	}
}

// short writes a path the way a terminal does.
func short(path string) string {
	home, err := os.UserHomeDir()
	if rest, ok := strings.CutPrefix(path, home+string(filepath.Separator)); err == nil && ok {
		return filepath.Join("~", rest)
	}
	return path
}

// plain shows the characters of a name that could disguise it.
func plain(name string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			return '\uFFFD'
		}
		return r
	}, name)
}
