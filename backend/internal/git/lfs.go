package git

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// pointer is what Git keeps in place of a file that Git LFS stores apart.
var pointer = regexp.MustCompile(`\Aversion https://git-lfs\.github\.com/spec/v1\noid sha256:(([0-9a-f]{2})([0-9a-f]{2})[0-9a-f]{60})\nsize ([0-9]{1,18})\n\z`)

// fill completes a checkout that Git has just written. Where Git LFS may not
// download, it leaves the pointer of every file, also when the content is on this
// computer. This writes those files once more, and nothing is left to download for
// them. The others stay pointers, as do all files of a step that fails. Between
// two commits only the files that differ count.
func (r Repository) fill(ctx context.Context, between ...string) {
	if !slices.ContainsFunc(r.settings, func(s string) bool { return strings.Contains(s, "=filter.lfs.") }) {
		return
	}
	list, err := r.command(ctx, "ls-files", "-z", "--", ":(attr:filter=lfs)")
	if err != nil || list == "" {
		return
	}
	names := strings.Split(strings.TrimSuffix(list, "\x00"), "\x00")
	if len(between) > 0 {
		list, _ = command(ctx, r.Root, append([]string{"diff-tree", "-r", "-z", "--no-renames", "--name-only"}, between...)...)
		written := map[string]bool{}
		for name := range strings.SplitSeq(list, "\x00") {
			written[name] = true
		}
		names = slices.DeleteFunc(names, func(name string) bool { return !written[name] })
	}
	store := "lfs"
	if said, err := r.command(ctx, "config", "--get", "lfs.storage"); err == nil && said != "\n" {
		store = strings.TrimSuffix(said, "\n")
	}
	if !filepath.IsAbs(store) {
		store = filepath.Join(r.common, store)
	}
	// One command has half a minute.
	const portion = 256 << 20
	var ready []string
	var total int64
	for i, name := range names {
		if ctx.Err() != nil {
			return
		}
		if size, ok := r.stored(name, store); ok {
			ready, total = append(ready, name), total+size
		}
		if len(ready) > 0 && (total >= portion || i == len(names)-1) {
			r.rewrite(ctx, ready)
			ready, total = nil, 0
		}
	}
}

// stored tells whether a file is a pointer to content on this computer. Git LFS
// drops content of another size and downloads it again.
func (r Repository) stored(name, store string) (int64, bool) {
	path := filepath.Join(r.Root, filepath.FromSlash(name))
	if st, err := os.Lstat(path); err != nil || !st.Mode().IsRegular() || st.Size() > 1024 {
		return 0, false
	}
	data, err := os.ReadFile(path)
	parts := pointer.FindStringSubmatch(string(data))
	if err != nil || parts == nil {
		return 0, false
	}
	size, _ := strconv.ParseInt(parts[4], 10, 64)
	st, err := os.Stat(filepath.Join(store, "objects", parts[2], parts[3], parts[1]))
	return size, err == nil && st.Mode().IsRegular() && st.Size() == size
}

func (r Repository) rewrite(ctx context.Context, names []string) {
	for _, name := range names {
		// Git leaves out a file that looks the way it wrote it.
		os.Chtimes(filepath.Join(r.Root, filepath.FromSlash(name)), time.Time{}, time.Unix(1, 0))
	}
	list, checkout := strings.Join(names, "\x00"), []string{"checkout-index", "-f", "-u", "-z", "--stdin"}
	if _, err := r.feed(ctx, list, append([]string{"-c", "lfs.fetchexclude="}, checkout...)...); err != nil {
		r.feed(context.WithoutCancel(ctx), list, checkout...)
	}
}
