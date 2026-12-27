package git

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// Folder is a place that a person chose for agents to work in.
type Folder struct {
	Root string
	// Place names the folder itself, and Identity the repository in it. They
	// are the same where there is none.
	Place, Identity string
	// Repository is nil where Git cannot be used. Reason then says why.
	Repository *Repository
	Reason     string
}

// Why Git cannot be used in a folder.
const (
	None     = "none"     // It is no repository.
	Inside   = "inside"   // It is a part of the repository above it.
	Empty    = "empty"    // No local branch has a commit.
	Settings = "settings" // The settings of the repository run other programs.
	Other    = "other"
)

// Guarded folders hold keys or the data that Git keeps for itself. An agent that
// writes there could start programs, whatever its rules for file names are.
var Guarded = errors.New("FOLDER_PRIVATE")

// Is tells whether this is still the folder of an earlier grant. One that has
// become a repository since then stays the same folder.
func (f Folder) Is(identity string) bool {
	return identity != "" && (identity == f.Identity || identity == f.Place)
}

// Open looks at any folder. It fails only when agents cannot work there at all,
// when the folder is changing or when its repository needs a Git to be installed.
func Open(ctx context.Context, path string) (Folder, error) {
	return openFolder(ctx, path, true)
}

// CheckFolder verifies a grant and returns the checked-out branch, if any.
// Reading repository instructions needs no scan of the working files.
func CheckFolder(ctx context.Context, path, identity string) (string, error) {
	f, err := openFolder(ctx, path, false)
	if err == programs.Missing("git") && f.Place == identity && identity != "" {
		return "", nil
	}
	if err != nil || f.Root != path || !f.Is(identity) {
		return "", stale
	}
	if f.Repository == nil {
		return "", nil
	}
	return f.Repository.Branch, nil
}

func openFolder(ctx context.Context, path string, statusNeeded bool) (Folder, error) {
	root, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(path) || !rootPath(root) || filepath.Dir(root) == root {
		return Folder{}, invalid
	}
	st, err := os.Lstat(root)
	if err != nil || !st.IsDir() || diskIdentity(st) == "" {
		return Folder{}, invalid
	}
	if guarded(root) {
		return Folder{}, Guarded
	}
	value := sha256.Sum256([]byte(root + "\x00" + diskIdentity(st)))
	f := Folder{Root: root, Place: hex.EncodeToString(value[:])}
	f.Identity = f.Place
	r, err := inspect(ctx, root, statusNeeded)
	if r.common != "" {
		f.Identity = r.Identity()
	}
	_, found := programs.First(ctx, "git")
	_, marker := os.Lstat(filepath.Join(root, ".git"))
	switch {
	case err == nil:
		f.Repository = &r
	case ctx.Err() != nil:
		return Folder{}, ctx.Err()
	case errors.Is(err, stale):
		return Folder{}, stale
	case os.IsNotExist(marker):
		f.Reason = None
		if within, _ := command(ctx, root, "rev-parse", "--is-inside-work-tree"); strings.TrimSpace(within) == "true" {
			f.Reason = Inside
		}
	case found != nil:
		return f, found
	case errors.Is(err, risky):
		f.Reason = Settings
	case errors.Is(err, empty):
		f.Reason = Empty
	default:
		f.Reason = Other
	}
	return f, nil
}

func guarded(root string) bool {
	for part := range strings.SplitSeq(strings.ToLower(root), string(filepath.Separator)) {
		if slices.Contains([]string{".git", ".ssh", ".gnupg", ".aws", ".kube"}, part) {
			return true
		}
	}
	// A repository without a checkout.
	return !slices.ContainsFunc([]string{"HEAD", "objects", "refs"}, func(name string) bool {
		_, err := os.Lstat(filepath.Join(root, name))
		return err != nil
	})
}
