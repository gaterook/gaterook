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

// Unnamed tells whether one of these words stands for a file or a folder of the
// history by its hash alone. Nobody sees from such a word which one it is.
func Unnamed(ctx context.Context, folder string, words []string) bool {
	var list strings.Builder
	for _, word := range words {
		if strings.Contains(word, "\n") {
			return true
		}
		if strings.HasPrefix(word, "-") || strings.Contains(word, ":") {
			continue
		}
		for _, name := range strings.Split(strings.ReplaceAll(word, "...", ".."), "..") {
			list.WriteString(strings.TrimPrefix(name, "^") + "\n")
		}
	}
	if list.Len() == 0 {
		return false
	}
	kinds, err := run(ctx, folder, strings.NewReader(list.String()), isolated, "cat-file", "--batch-check=%(objecttype)")
	if err != nil {
		// Without a repository there is no history.
		return answer(ctx, folder, "rev-parse", "--git-dir") != ""
	}
	return slices.ContainsFunc(strings.Split(kinds, "\n"), func(kind string) bool { return kind == "blob" || kind == "tree" })
}

// inside tells whether a path is a folder or lies in it.
func inside(path, dir string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && filepath.IsLocal(rel)
}
