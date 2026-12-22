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
	"strings"
	"sync"
)

// Download is a published build that GateRook can install. Its size and hash
// ship with the application. Nothing that comes with a download can change them.
type Download struct {
	Version string `json:"version"`
	// Where the archive comes from, in words that a person can check.
	Source string `json:"source"`
	Size   int64  `json:"size"`

	url, hash string
	// The folder of the archive that holds the program.
	inside string
}

// The project behind GitHub Desktop builds Git for use from any folder. GitHub
// publishes its command line tool itself.
var downloads = map[string]Download{
	"git/darwin/arm64": {"2.56.1-1", "github.com/desktop/dugite-native", 63505301,
		"https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-arm64.tar.gz",
		"50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a", ""},
	"git/darwin/amd64": {"2.56.1-1", "github.com/desktop/dugite-native", 67474483,
		"https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-x64.tar.gz",
		"4522e2bdcc52c8f205f5fe561d337a24fa0a16d190ac47eb85fcc09a5fdb9da4", ""},
	"gh/darwin/arm64": {"2.108.0", "github.com/cli/cli", 14320655,
		"https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_arm64.zip",
		"1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509", "gh_2.108.0_macOS_arm64"},
	"gh/darwin/amd64": {"2.108.0", "github.com/cli/cli", 15944025,
		"https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_amd64.zip",
		"6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4", "gh_2.108.0_macOS_amd64"},
}

var (
	unavailable  = errors.New("UNAVAILABLE")
	incompatible = errors.New("INCOMPATIBLE")
	integrity    = errors.New("INTEGRITY")

	installing sync.Mutex
	transport  http.RoundTripper = &http.Transport{DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 65536}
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

// Install downloads GateRook's own copy after a person agreed to it. Nothing
// from the archive runs before its hash matches. The copy appears whole or not
// at all, and other programs of this computer stay as they are.
func Install(ctx context.Context, name string) error {
	d, err := Offer(name)
	if err != nil {
		return err
	}
	installing.Lock()
	defer installing.Unlock()
	target := filepath.Join(Dir, name+"-"+d.Version)
	if p := own(name, target); p.usable(ctx, name) {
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
	archive, err := os.OpenFile(filepath.Join(stage, "archive"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return unavailable
	}
	defer archive.Close()
	if err := d.fetch(ctx, archive); err != nil {
		return err
	}
	folder := filepath.Join(stage, name)
	if os.Mkdir(folder, 0700) != nil {
		return unavailable
	}
	root, err := os.OpenRoot(folder)
	if err != nil {
		return unavailable
	}
	defer root.Close()
	if err := d.unpack(ctx, root, archive); err != nil {
		return err
	}
	if p := own(name, folder); !p.usable(ctx, name) {
		return unavailable
	}
	// An unusable copy of the same version can only be a damaged one.
	if os.RemoveAll(target) != nil || ctx.Err() != nil || os.Rename(folder, target) != nil {
		return unavailable
	}
	return nil
}

// Refresh brings GateRook's own copies to the versions of this release. The
// person agreed to them when the first one was installed. An old copy stays
// until the next start, because a command can still use it.
func Refresh(ctx context.Context) {
	clean()
	for _, name := range []string{"git", "gh"} {
		d, err := Offer(name)
		copies := installed(name)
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

// clean removes what an installation left when GateRook ended during it.
func clean() {
	installing.Lock()
	defer installing.Unlock()
	if Dir == "" {
		return
	}
	left, _ := filepath.Glob(filepath.Join(Dir, stages+"*"))
	for _, dir := range left {
		os.RemoveAll(dir)
	}
}

func trusted(u *url.URL) bool {
	return u.Scheme == "https" && u.User == nil && (u.Host == "release-assets.githubusercontent.com" || u.Host == "objects.githubusercontent.com")
}

func (d Download) fetch(ctx context.Context, out io.Writer) error {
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
	n, err := io.Copy(io.MultiWriter(out, hash), io.LimitReader(resp.Body, d.Size+1))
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
	if strings.HasSuffix(d.url, ".zip") {
		list, err := zip.NewReader(archive, d.Size)
		if err != nil {
			return integrity
		}
		for _, f := range list.File {
			name, ok := strings.CutPrefix(f.Name, d.inside+"/")
			if !ok || !f.Mode().IsRegular() {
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
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return unavailable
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
		name := path.Clean(h.Name)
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
			if root.MkdirAll(path.Dir(name), 0700) != nil || root.Link(path.Clean(h.Linkname), name) != nil {
				return integrity
			}
		case tar.TypeXGlobalHeader:
		default:
			return integrity
		}
	}
}
