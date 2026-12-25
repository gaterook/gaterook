package programs

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

// Download is a published build that GateRook can install. Its size and hash
// ship with the application. Nothing that comes with a download can change them.
type Download struct {
	Version string `json:"version"`
	// Where the archive comes from, in words that a person can check.
	Source string `json:"source"`
	Size   int64  `json:"size"`

	// Without the name of an archive at its end, the address leads to the program
	// itself.
	url, hash string
	// The folder of the archive that holds the program.
	inside string
	// What GateRook keeps of the build. Without a list that is everything.
	parts []part
}

// part is a file of a build as the vendor published it, byte for byte.
type part struct {
	name string
	size int64
	hash string
}

// The project behind GitHub Desktop builds Git for use from any folder. GitHub
// publishes its command line tool itself, and so do the vendors of the AI
// programs. GateRook was tried with exactly these builds.
var downloads = map[string]Download{
	"git/darwin/arm64": {
		Version: "2.56.1-1", Source: "github.com/desktop/dugite-native", Size: 63505301,
		url:  "https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-arm64.tar.gz",
		hash: "50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a",
	},
	"git/darwin/amd64": {
		Version: "2.56.1-1", Source: "github.com/desktop/dugite-native", Size: 67474483,
		url:  "https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-x64.tar.gz",
		hash: "4522e2bdcc52c8f205f5fe561d337a24fa0a16d190ac47eb85fcc09a5fdb9da4",
	},
	"gh/darwin/arm64": {
		Version: "2.108.0", Source: "github.com/cli/cli", Size: 14320655,
		url:  "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_arm64.zip",
		hash: "1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509", inside: "gh_2.108.0_macOS_arm64",
	},
	"gh/darwin/amd64": {
		Version: "2.108.0", Source: "github.com/cli/cli", Size: 15944025,
		url:  "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_amd64.zip",
		hash: "6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4", inside: "gh_2.108.0_macOS_amd64",
	},
	// Its scripts have no signature, so whoever uses the package compares it with
	// a fingerprint of all of its files.
	"cursor/darwin/arm64": {
		Version: "2026.12.15-99da7c2", Source: "downloads.cursor.com", Size: 169836000,
		url:  "https://downloads.cursor.com/lab/2026.12.15-99da7c2/darwin/arm64/agent-cli-package.tar.gz",
		hash: "d2b3a158776ff32817672cce28e516bf9a0d0e589c7ee37e93ff5c7cf6f1a9dd", inside: "dist-package",
	},
	"agy/darwin/arm64": {
		Version: "1.5.25", Source: "github.com/google-antigravity/antigravity-cli", Size: 90615429,
		url:   "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.25/agy_cli_mac_arm64.tar.gz",
		hash:  "e9ed99d5c5fda4dd3e426382e1b4d89965f52bfedea5883f9539225cb3f408c7",
		parts: []part{{"antigravity", 262077584, "da2e790b0ee453a3ad5f2325afacc88d9fc1ff3136e377113ab2edaf15c3edb5"}},
	},
	"claude/darwin/arm64": {
		Version: "2.1.332", Source: "downloads.claude.ai", Size: 383795280,
		url:   "https://downloads.claude.ai/claude-code-releases/2.1.332/darwin-arm64/claude",
		hash:  "5b8214f8f082f3187420b27b4063b9b4f4d9412cd66ea436d6d1966ad582700f",
		parts: []part{{"claude", 383795280, "5b8214f8f082f3187420b27b4063b9b4f4d9412cd66ea436d6d1966ad582700f"}},
	},
	"codex/darwin/arm64": {
		Version: "0.173.0", Source: "github.com/openai/codex", Size: 171353530,
		url:  "https://github.com/openai/codex/releases/download/rust-v0.173.0/codex-package-aarch64-apple-darwin.tar.gz",
		hash: "128aac3bc103ec9bceb98245b3354d3feb064291d80ee4895753b9174ef6e13c",
		parts: []part{
			{"bin/codex", 290131264, "c1b28ffe0db1902e6b4e0c8c7df8c028cd0f4509e248ed13e0008bd3923df6f2"},
			{"bin/codex-code-mode-host", 62445328, "755edf56bbeae75078388b6d23bd4bf9520ae200b26a1f73116d02a98f1b3d40"},
		},
	},
	"copilot/darwin/arm64": {
		Version: "1.0.129", Source: "registry.npmjs.org", Size: 173759084,
		url:  "https://registry.npmjs.org/@github/copilot-darwin-arm64/-/copilot-darwin-arm64-1.0.129.tgz",
		hash: "46fadf38f617932319e431219628286cef58d66be912ce45e7bc7e0becbc7b16", inside: "package",
		parts: []part{{"copilot", 235556128, "cb3ed7c1687351480be40134599f4802a7b3823e1a9e594747ce7a383a269b06"}},
	},
}

var (
	unavailable  = errors.New("UNAVAILABLE")
	incompatible = errors.New("INCOMPATIBLE")
	integrity    = errors.New("INTEGRITY")

	// Whoever installs something holds it for reading, and also the lock of that
	// program. The download of one does not keep another one waiting.
	installing sync.RWMutex
	locks      sync.Map

	silence                     = time.Minute
	transport http.RoundTripper = &http.Transport{DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 65536}
)

// An installation prepares a copy in a folder with this name. Other tools have
// their own installers next to it.
const stages = "preparing-"

// Offer names the build that Install would download.
func Offer(name string) (Download, error) {
	d, ok := downloads[name+"/"+runtime.GOOS+"/"+runtime.GOARCH]
	if !ok || Dir == "" {
		return Download{}, incompatible
	}
	return d, nil
}

// Install downloads GateRook's own copy after a person agreed to it.
func Install(ctx context.Context, name string) error {
	d, err := Offer(name)
	if err != nil {
		return err
	}
	return d.Place(ctx, name, d.Fetch, func(ctx context.Context, dir string) bool {
		p := own(name, dir)
		return p.usable(ctx, name)
	})
}

// Folder is where GateRook keeps this build of a program.
func (d Download) Folder(name string) string { return filepath.Join(Dir, name+"-"+d.Version) }

// Place makes GateRook's own copy of a program. fill writes its files into an
// empty folder, and check looks at them before anybody can use them. The copy
// appears whole or not at all, and other programs of this computer stay as they are.
func (d Download) Place(ctx context.Context, name string, fill func(context.Context, string) error, check func(context.Context, string) bool) error {
	installing.RLock()
	defer installing.RUnlock()
	lock, _ := locks.LoadOrStore(name, new(sync.Mutex))
	lock.(*sync.Mutex).Lock()
	defer lock.(*sync.Mutex).Unlock()
	target := d.Folder(name)
	if check(ctx, target) {
		return nil
	}
	if os.MkdirAll(Dir, 0700) != nil {
		return unavailable
	}
	if real, err := filepath.EvalSymlinks(Dir); err != nil || real != Dir {
		return unavailable
	}
	if st, err := os.Lstat(Dir); err != nil || runtime.GOOS != "windows" && st.Mode().Perm()&0077 != 0 {
		return unavailable
	}
	stage, err := os.MkdirTemp(Dir, stages)
	if err != nil {
		return unavailable
	}
	defer os.RemoveAll(stage)
	folder := filepath.Join(stage, filepath.Base(target))
	if os.Mkdir(folder, 0700) != nil {
		return unavailable
	}
	if err := fill(ctx, folder); err != nil {
		return err
	}
	if !check(ctx, folder) {
		return unavailable
	}
	// An unusable copy of the same version can only be a damaged one.
	if os.RemoveAll(target) != nil || ctx.Err() != nil || os.Rename(folder, target) != nil {
		return unavailable
	}
	return nil
}

// Fetch downloads the build into an empty folder. Nothing from it is used before
// its hash matches.
func (d Download) Fetch(ctx context.Context, folder string) error {
	archive, err := os.CreateTemp(filepath.Dir(folder), "archive-")
	if err != nil {
		return unavailable
	}
	defer os.Remove(archive.Name())
	defer archive.Close()
	if err := d.fetch(ctx, archive); err != nil {
		return err
	}
	root, err := os.OpenRoot(folder)
	if err != nil {
		return unavailable
	}
	defer root.Close()
	return d.unpack(ctx, root, archive)
}

// Holds tells whether a folder has the files that GateRook keeps of this build,
// byte for byte.
func (d Download) Holds(ctx context.Context, folder string) bool {
	for _, p := range d.parts {
		if ctx.Err() != nil || !p.is(filepath.Join(folder, filepath.FromSlash(p.name))) {
			return false
		}
	}
	return len(d.parts) > 0
}

func (p part) is(path string) bool {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() != p.size {
		return false
	}
	content, err := os.Open(path)
	if err != nil {
		return false
	}
	defer content.Close()
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(content, p.size+1))
	return err == nil && n == p.size && hex.EncodeToString(hash.Sum(nil)) == p.hash
}

// Refresh brings GateRook's own copies to the versions of this release. The
// person agreed to them when the first one was installed. An old copy stays
// until the next start, because a command can still use it.
func Refresh(ctx context.Context) {
	clean()
	for _, name := range []string{"git", "gh"} {
		d, err := Offer(name)
		copies := Copies(name)
		if err != nil || len(copies) == 0 {
			continue
		}
		current := filepath.Join(Dir, name+"-"+d.Version)
		if p := own(name, current); !p.usable(ctx, name) {
			Install(ctx, name)
			continue
		}
		for _, dir := range copies {
			if dir != current {
				os.RemoveAll(dir)
			}
		}
	}
}

// clean removes what an installation left when GateRook ended during it. While
// another one goes on, that waits for the next start.
func clean() {
	if Dir == "" || !installing.TryLock() {
		return
	}
	defer installing.Unlock()
	left, _ := filepath.Glob(filepath.Join(Dir, stages+"*"))
	for _, dir := range left {
		os.RemoveAll(dir)
	}
}

func trusted(u *url.URL) bool {
	return u.Scheme == "https" && u.User == nil && (u.Host == "release-assets.githubusercontent.com" || u.Host == "objects.githubusercontent.com")
}

// alive notes that a download goes on.
type alive func()

func (a alive) Write(p []byte) (int, error) { a(); return len(p), nil }

func (d Download) fetch(ctx context.Context, out io.Writer) error {
	// A connection that brings nothing for this long does not come back.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	idle := time.AfterFunc(silence, cancel)
	defer idle.Stop()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.url, nil)
	if err != nil {
		return unavailable
	}
	client := http.Client{Transport: transport, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) > 2 || !trusted(r.URL) {
			return integrity
		}
		return nil
	}}
	resp, err := client.Do(req)
	if errors.Is(err, integrity) {
		return integrity
	}
	if err != nil {
		return unavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return unavailable
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, hash, alive(func() { idle.Reset(silence) })), io.LimitReader(resp.Body, d.Size+1))
	if err != nil || n < d.Size {
		return unavailable
	}
	if n != d.Size || hex.EncodeToString(hash.Sum(nil)) != d.hash {
		return integrity
	}
	return nil
}

// Far more than either build needs. The hash already names one exact archive.
const (
	maxFiles = 20000
	maxBytes = 1 << 30
)

// unpack writes the program's folder. The root refuses every path that leaves it.
func (d Download) unpack(ctx context.Context, root *os.Root, archive *os.File) error {
	left, count := int64(maxBytes), 0
	put := func(name string, mode os.FileMode, content io.Reader) error {
		count++
		if ctx.Err() != nil || count > maxFiles {
			return unavailable
		}
		perm := os.FileMode(0600)
		if mode&0o111 != 0 {
			perm = 0700
		}
		if root.MkdirAll(path.Dir(name), 0700) != nil {
			return integrity
		}
		f, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
		if err != nil {
			return integrity
		}
		n, err := io.Copy(f, io.LimitReader(content, left+1))
		left -= n
		if e := f.Close(); err != nil || e != nil || left < 0 {
			return unavailable
		}
		return nil
	}
	// The name in the own copy, or nothing for what stays out of it.
	kept := func(name string) string {
		if d.inside != "" {
			var ok bool
			if name, ok = strings.CutPrefix(name, d.inside+"/"); !ok {
				return ""
			}
		}
		if len(d.parts) > 0 && !slices.ContainsFunc(d.parts, func(p part) bool { return p.name == name }) {
			return ""
		}
		return name
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return unavailable
	}
	if strings.HasSuffix(d.url, ".zip") {
		list, err := zip.NewReader(archive, d.Size)
		if err != nil {
			return integrity
		}
		for _, f := range list.File {
			name := kept(f.Name)
			if name == "" || !f.Mode().IsRegular() {
				continue
			}
			content, err := f.Open()
			if err != nil {
				return integrity
			}
			err = put(name, f.Mode(), content)
			content.Close()
			if err != nil {
				return err
			}
		}
		return nil
	}
	if !strings.HasSuffix(d.url, ".tar.gz") && !strings.HasSuffix(d.url, ".tgz") {
		return put(d.parts[0].name, 0755, archive)
	}
	stream, err := gzip.NewReader(archive)
	if err != nil {
		return integrity
	}
	defer stream.Close()
	list := tar.NewReader(stream)
	for {
		h, err := list.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return integrity
		}
		name := kept(path.Clean(h.Name))
		if name == "" {
			continue
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if name != "." && root.MkdirAll(name, 0700) != nil {
				return integrity
			}
		case tar.TypeReg:
			if err := put(name, h.FileInfo().Mode(), list); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if path.IsAbs(h.Linkname) || !filepath.IsLocal(path.Join(path.Dir(name), h.Linkname)) || root.MkdirAll(path.Dir(name), 0700) != nil || root.Symlink(h.Linkname, name) != nil {
				return integrity
			}
		case tar.TypeLink:
			from := kept(path.Clean(h.Linkname))
			if from == "" || root.MkdirAll(path.Dir(name), 0700) != nil || root.Link(from, name) != nil {
				return integrity
			}
		case tar.TypeXGlobalHeader:
		default:
			return integrity
		}
	}
}
