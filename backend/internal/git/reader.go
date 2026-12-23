package git

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// Reading is a command with the words of an AI app. Nobody has checked them, and
// Git opens whatever it is told to. So the caller confines it.
type Reading struct {
	*exec.Cmd
	// The files of Git that start.
	Programs []string
	// Where the history and the settings lie that the command needs.
	Places []string
	// The files with one of the closed names that are part of the history anyway. Git
	// opens them to see whether they have changed.
	Tracked []string
}

const noAttributes = "core.attributesFile=" + os.DevNull

// Reader prepares such a command for a folder in root, where files that match one of
// the closed patterns stay shut. Git looks for no repository above root, and the
// history of one is not among the places.
func Reader(ctx context.Context, root, folder string, closed []string, args ...string) (Reading, error) {
	r := Reading{}
	home, err := os.UserHomeDir()
	if err != nil {
		return r, err
	}
	// The settings of the person say which files to ignore. No filter can start.
	settings, _ := preferred(ctx, folder)
	settings = slices.DeleteFunc(settings, func(s setting) bool { return strings.HasPrefix(s.name(), "filter.") })
	env := append(isolated[:len(isolated):len(isolated)], given(settings)...)
	// Files of a project that have the shape of a repository are none, and a submodule
	// shows no more than its commits.
	args = append([]string{"-c", noAttributes, "-c", "core.quotePath=false", "-c", "color.ui=false", "-c", "safe.bareRepository=explicit", "-c", "diff.submodule=short"}, args...)
	r.Cmd, err = prepare(ctx, folder, append(env, "GIT_CEILING_DIRECTORIES="+filepath.Dir(root)), args...)
	if err != nil {
		return r, err
	}
	for _, path := range []string{r.Path, filepath.Join(answer(ctx, folder, "--exec-path"), "git")} {
		if path, err = filepath.EvalSymlinks(path); err != nil {
			return r, err
		}
		r.Programs = append(r.Programs, path)
	}
	r.Path = r.Programs[0]
	top := filepath.FromSlash(answer(ctx, folder, "rev-parse", "--show-toplevel"))
	for _, path := range slices.Compact([]string{root, top}) {
		if !inside(path, root) {
			continue
		}
		if common, err := locate(ctx, path); err == nil {
			r.Places = append(r.Places, common)
		}
		if path == top {
			for _, name := range strings.Split(answer(ctx, top, append([]string{"ls-files", "-z", "--"}, closed...)...), "\x00") {
				if name != "" {
					r.Tracked = append(r.Tracked, filepath.Join(top, filepath.FromSlash(name)))
				}
			}
		}
	}
	ignored := filepath.Join(home, ".config", "git", "ignore")
	for _, s := range settings {
		if s.name() == "core.excludesfile" {
			ignored = s.value
			if rest, ok := strings.CutPrefix(ignored, "~/"); ok {
				ignored = filepath.Join(home, rest)
			}
		}
	}
	if ignored, err := filepath.EvalSymlinks(ignored); err == nil && filepath.IsAbs(ignored) {
		r.Places = append(r.Places, ignored)
	}
	return r, nil
}

// Enforce makes a list of attributes stronger than any other. Everybody who changes the
// files of a repository can change its .gitattributes as well, and that is stronger than
// a setting. The strongest list lies in the folder that the checkouts of a repository
// share, so Git gets a folder with links to all that is in there, and a list of its own.
// The command needs the empty folder to its end.
func (r *Reading) Enforce(ctx context.Context, empty, attributes string) error {
	list := filepath.Join(empty, "attributes")
	r.Args[slices.Index(r.Args, noAttributes)] = "core.attributesFile=" + list
	if err := os.WriteFile(list, []byte(attributes), 0600); err != nil {
		return err
	}
	shared := filepath.FromSlash(answer(ctx, r.Dir, "rev-parse", "--path-format=absolute", "--git-common-dir"))
	if shared == "" {
		// Without a repository there is no history.
		return nil
	}
	links := filepath.Join(empty, "shared")
	for _, name := range []string{"", "info"} {
		entries, err := os.ReadDir(filepath.Join(shared, name))
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if err := os.Mkdir(filepath.Join(links, name), 0700); err != nil {
			return err
		}
		for _, e := range entries {
			if path := filepath.Join(name, e.Name()); path != "info" && path != filepath.Join("info", "attributes") {
				if err := os.Symlink(filepath.Join(shared, path), filepath.Join(links, path)); err != nil {
					return err
				}
			}
		}
	}
	own, err := os.ReadFile(filepath.Join(shared, "info", "attributes"))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	r.Env = append(r.Env, "GIT_COMMON_DIR="+links)
	return os.WriteFile(filepath.Join(links, "info", "attributes"), []byte(string(own)+"\n"+attributes), 0600)
}

// Unnamed tells whether a command names a file or a folder of the history in a way that
// does not say which one it is, such as by its hash. A search in a folder of a commit
// counts too: Git looks up no attributes there.
func Unnamed(ctx context.Context, folder string, command ...string) bool {
	var names []string
	for _, word := range command[1:] {
		if strings.Contains(word, "\n") {
			return true
		}
		switch {
		case strings.HasPrefix(word, "-"):
		case strings.Contains(word, ":"):
			if command[0] == "grep" {
				names = append(names, word)
			}
		default:
			for _, name := range strings.Split(strings.ReplaceAll(word, "...", ".."), "..") {
				// A tag can stand for a file as well.
				names = append(names, strings.TrimPrefix(name, "^")+"^{}")
			}
		}
	}
	if names == nil {
		return false
	}
	kinds, err := run(ctx, folder, strings.NewReader(strings.Join(names, "\n")+"\n"), isolated, "cat-file", "--batch-check=%(objecttype)")
	if err != nil {
		// Without a repository there is no history.
		return answer(ctx, folder, "rev-parse", "--git-dir") != ""
	}
	for i, kind := range strings.Split(kinds, "\n") {
		if kind == "tree" || kind == "blob" && !strings.Contains(names[i], ":") {
			return true
		}
	}
	return false
}

// inside tells whether a path is a folder or lies in it.
func inside(path, dir string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && filepath.IsLocal(rel)
}
