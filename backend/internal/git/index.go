package git

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

// IndexRevision uses only repository metadata. A linked worktree has an
// independent folder grant even when its object store is shared.
type IndexRevision struct {
	Folder, Head string
}

func IndexHead(ctx context.Context, root, expected string) (IndexRevision, error) {
	if expected == "" {
		return IndexRevision{}, invalid
	}
	r, err := inspect(ctx, root, false)
	if err != nil || r.Identity() != expected {
		return IndexRevision{}, stale
	}
	st, err := os.Lstat(root)
	if err != nil || !st.IsDir() || diskIdentity(st) == "" {
		return IndexRevision{}, stale
	}
	fingerprint := sha256.Sum256([]byte(expected + "\x00" + root + "\x00" + diskIdentity(st)))
	return IndexRevision{Folder: hex.EncodeToString(fingerprint[:]), Head: r.Head}, nil
}

// CommittedPaths walks tree objects, never blobs, the staging area, the
// worktree or nested repositories. The caller separately authorizes this read.
func CommittedPaths(ctx context.Context, root, expected string, pin IndexRevision) ([]string, error) {
	revision, err := IndexHead(ctx, root, expected)
	if err != nil || revision != pin {
		return nil, stale
	}
	data, err := command(ctx, root, "ls-tree", "--full-tree", "-r", "-z", revision.Head, "--")
	if err != nil {
		return nil, err
	}
	paths := []string{}
	for record := range strings.SplitSeq(data, "\x00") {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		metadata, path, ok := strings.Cut(record, "\t")
		if !ok || !strings.HasPrefix(metadata, "100644 blob ") && !strings.HasPrefix(metadata, "100755 blob ") {
			continue
		}
		if len(path) > 4096 || !utf8.ValidString(path) || !filepath.IsLocal(path) || filepath.ToSlash(filepath.Clean(path)) != path || strings.Contains(path, "\\") ||
			strings.IndexFunc(path, func(c rune) bool { return unicode.IsControl(c) || unicode.In(c, unicode.Cf, unicode.Zl, unicode.Zp) }) >= 0 {
			continue
		}
		if len(paths) >= 200000 {
			return nil, invalid
		}
		paths = append(paths, path)
	}
	if after, err := IndexHead(ctx, root, expected); err != nil || after != pin {
		return nil, stale
	}
	return paths, nil
}
