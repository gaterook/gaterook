package agents

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

// An explicit native action obtains this one signed, notarized executable.
// Do not execute npm scripts, shell installers or code from the archive.
const (
	copilotURL         = "https://registry.npmjs.org/@github/copilot-darwin-arm64/-/copilot-darwin-arm64-1.0.129.tgz"
	copilotArchiveSize = 173759084
	copilotBinarySize  = 235556128
	copilotArchiveHash = "46fadf38f617932319e431219628286cef58d66be912ce45e7bc7e0becbc7b16"
	copilotBinaryHash  = "cb3ed7c1687351480be40134599f4802a7b3823e1a9e594747ce7a383a269b06"
)

func copilotTarget(dir string) string {
	if !filepath.IsAbs(dir) || filepath.Base(dir) != "copilot" {
		return ""
	}
	parent := filepath.Dir(dir)
	if usesExtraProfile(dir) {
		parent = filepath.Dir(parent)
	}
	return filepath.Join(parent, "tools", "copilot-"+providers["copilot"].version, "copilot")
}
func canInstallCopilot(dir string) bool {
	path := copilotTarget(dir)
	_, err := os.Lstat(path)
	return runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" && path != "" && os.IsNotExist(err)
}
func copyPinned(out io.Writer, source io.Reader, size int64, expected string) error {
	hash := sha256.New()
	n, e := io.Copy(io.MultiWriter(out, hash), io.LimitReader(source, size+1))
	if e != nil || n != size || hex.EncodeToString(hash.Sum(nil)) != expected {
		return unavailable
	}
	return nil
}

func unpackCopilot(archive io.ReadSeeker, dest io.Writer) error {
	if err := copyPinned(io.Discard, archive, copilotArchiveSize, copilotArchiveHash); err != nil {
		return err
	}
	if _, err := archive.Seek(0, 0); err != nil {
		return unavailable
	}
	gz, err := gzip.NewReader(archive)
	if err != nil {
		return unavailable
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	first, err := tr.Next()
	if err != nil || first.Typeflag != tar.TypeReg || first.Name != "package/copilot" || first.Size != copilotBinarySize {
		return unavailable
	}
	return copyPinned(dest, tr, copilotBinarySize, copilotBinaryHash)
}
func Install(ctx context.Context, id string, selected ...string) error {
	if id != "copilot" {
		return invalid
	}
	dir := privateProfile(id, selected...)
	p := providers[id]
	if !canInstallCopilot(dir) || safeACPProfile(dir) != nil {
		return unavailable
	}
	if _, _, ok := p.desktop(ctx); !ok {
		return unavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()
	target := copilotTarget(dir)
	root := filepath.Dir(target)
	for _, d := range []string{filepath.Dir(root), root} {
		if err := os.Mkdir(d, 0700); err != nil && !os.IsExist(err) {
			return unavailable
		}
		if st, err := os.Lstat(d); err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
			return unavailable
		}
	}
	stage, err := os.MkdirTemp(root, "install-")
	if err != nil {
		return unavailable
	}
	defer os.RemoveAll(stage)
	request, err := http.NewRequestWithContext(ctx, "GET", copilotURL, nil)
	if err != nil {
		return unavailable
	}
	client := http.Client{Transport: &http.Transport{DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 32768}, CheckRedirect: func(*http.Request, []*http.Request) error { return unavailable }}
	response, err := client.Do(request)
	if err != nil {
		return unavailable
	}
	defer response.Body.Close()
	if response.StatusCode != 200 || response.ContentLength > copilotArchiveSize {
		return unavailable
	}
	archive, err := os.OpenFile(filepath.Join(stage, "package.tgz"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return unavailable
	}
	defer archive.Close()
	if err := copyPinned(archive, response.Body, copilotArchiveSize, copilotArchiveHash); err != nil {
		return err
	}
	if _, err := archive.Seek(0, 0); err != nil {
		return unavailable
	}
	path := filepath.Join(stage, "copilot")
	binary, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0700)
	if err != nil {
		return unavailable
	}
	err = unpackCopilot(archive, binary)
	if binary.Close() != nil || err != nil {
		return unavailable
	}
	if _, ok := p.verifyRunner(ctx, path); !ok {
		return unavailable
	}
	check := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "--check-notarization", "-R=notarized", path)
	check.Env = []string{"PATH=/usr/bin:/bin"}
	if check.Run() != nil || ctx.Err() != nil {
		return unavailable
	}
	confirmed, err := os.Open(path)
	if err != nil {
		return unavailable
	}
	defer confirmed.Close()
	if copyPinned(io.Discard, confirmed, copilotBinarySize, copilotBinaryHash) != nil || ctx.Err() != nil || os.Link(path, target) != nil {
		return unavailable
	}
	return nil
}
