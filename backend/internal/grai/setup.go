package grai

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"debug/macho"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"
)

// Pins are distributed with the application, never obtained from a checksum
// next to a download. These exact GRAI v0.7.1 artifacts (release c4087fc)
// also require online Apple notarization and the pinned Developer ID.
type release struct {
	arch                    string
	cpu                     macho.Cpu
	archiveSize, binarySize int64
	archiveHash, binaryHash string
}

var pins = map[string]release{
	"arm64": {"arm64", macho.CpuArm64, 7764302, 17870912,
		"02fbceb3bf6f3dae73aeee440380e25a06e8b601bcd6ab18522e00f44f690a0c",
		"a8361a797a441719b8b73ea4f8735da2a0186e444520a1e3908971ff28648ba4"},
	"amd64": {"amd64", macho.CpuAmd64, 8524815, 19412928,
		"2a1b6a8d427c4b031d0ac815433994624076a24acbd51ff8da07a5a12b3c9ebc",
		"07a3cdb65da6b3f4136c2e61b5a8d58d3be8263f70458ff7716f170c5d52450e"},
}

var (
	setupFailed = errors.New("GRAI setup failed. Retry with network access or install a signed CLI.")
	notTrusted  = errors.New("GRAI setup could not verify the installer. Update GateRook or install the signed CLI.")
)

func fresh(now time.Time) bool {
	return !now.Before(time.Date(2026, 12, 21, 14, 58, 18, 0, time.UTC)) && now.Before(time.Date(2027, 3, 21, 0, 0, 0, 0, time.UTC))
}

// Only a controller built with a pinned CLI may provision it. The CLI is
// verified separately from the one-use importer, even inside a signed app.
var BundledDigest, BundledSize string

func installPin() (release, bool) {
	p, ok := pins[runtime.GOARCH]
	if !ok {
		return release{}, false
	}
	if BundledDigest == "" && BundledSize == "" {
		return p, true
	}
	n, err := strconv.ParseInt(BundledSize, 10, 64)
	if _, e := hex.DecodeString(BundledDigest); e != nil || len(BundledDigest) != 64 || err != nil || n <= 0 || n > 128<<20 {
		return release{}, false
	}
	p.binaryHash, p.binarySize = BundledDigest, n
	return p, true
}

func installerBytes(ctx context.Context, p release) ([]byte, error) {
	if BundledDigest == "" {
		archive, err := download(ctx, p)
		if err != nil {
			return nil, err
		}
		return unpack(archive, p)
	}
	core, err := os.Executable()
	if err != nil {
		return nil, notTrusted
	}
	path := filepath.Join(filepath.Dir(core), "transition", "grai")
	if !matches(path, p) {
		return nil, notTrusted
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, notTrusted
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, p.binarySize+1))
	if err != nil || int64(len(data)) != p.binarySize || digest(data) != p.binaryHash {
		return nil, notTrusted
	}
	return data, nil
}

func privateCLI(profile string) string {
	if runtime.GOOS != "darwin" || !filepath.IsAbs(profile) || filepath.Clean(profile) != profile || pins[runtime.GOARCH].arch == "" {
		return ""
	}
	dir := "grai-" + version + "-" + runtime.GOARCH
	if _, ok := installPin(); !ok {
		return ""
	}
	if BundledDigest != "" {
		dir += "-" + BundledDigest
	}
	return filepath.Join(profile, "tools", dir, "grai")
}

func ensure(ctx context.Context, profile string) error {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return notTrusted
	}
	if _, err = os.Lstat(filepath.Join(home, ".local", "bin", "grai")); !os.IsNotExist(err) {
		return nil
	}
	target := privateCLI(profile)
	if target == "" {
		return notTrusted
	}
	if _, err = os.Lstat(target); !os.IsNotExist(err) {
		return nil
	}
	if !fresh(time.Now()) {
		return notTrusted
	}
	dir := filepath.Dir(target)
	real, err := filepath.EvalSymlinks(profile)
	if err != nil || real != profile {
		return notTrusted
	}
	for _, path := range []string{filepath.Dir(dir), dir} {
		if err := os.Mkdir(path, 0700); err != nil && !os.IsExist(err) {
			return setupFailed
		}
		st, err := os.Lstat(path)
		if err != nil || !st.IsDir() || !trustedOwner(st) || st.Mode().Perm()&0077 != 0 {
			return notTrusted
		}
	}
	lock, err := setupLock(dir)
	if err != nil {
		return errors.New("GRAI setup is already running or its private directory is unavailable. Retry shortly.")
	}
	defer lock.Close()
	if _, err = os.Lstat(target); !os.IsNotExist(err) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	pin, valid := installPin()
	if !valid {
		return notTrusted
	}
	binary, err := installerBytes(ctx, pin)
	if err != nil {
		return err
	}
	staging, err := os.MkdirTemp(dir, "stage-")
	if err != nil {
		return setupFailed
	}
	defer os.RemoveAll(staging)
	source := filepath.Join(staging, "grai")
	if err := os.WriteFile(source, binary, 0700); err != nil {
		return setupFailed
	}
	if !notarized(ctx, source, pin) {
		return notTrusted
	}
	var info cliVersion
	if !readCLI(cli(ctx, source, home, "version", "--json"), &info) || info.Version != version || info.ProtocolVersion != 1 || info.ExtraUpdateKeys || BundledDigest != "" && !info.supportsImport() {
		return notTrusted
	}
	// An atomic, no-replace publication leaves previous versions, any user
	// installation and every IDE config intact.
	if ctx.Err() != nil || !fresh(time.Now()) || !matches(source, pin) || os.Link(source, target) != nil {
		return setupFailed
	}
	return nil
}

func trustedRedirect(u *url.URL) bool {
	return u.Scheme == "https" && u.User == nil && u.Fragment == "" && (u.Host == "release-assets.githubusercontent.com" || u.Host == "objects.githubusercontent.com")
}
func download(ctx context.Context, pin release) ([]byte, error) {
	endpoint := fmt.Sprintf("https://github.com/gaterook/grai/releases/download/v%s/grai-%s-darwin-%s.tar.gz", version, version, pin.arch)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, setupFailed
	}
	client := &http.Client{Transport: &http.Transport{DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 65536},
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) > 2 || !trustedRedirect(r.URL) {
				return notTrusted
			}
			return nil
		}}
	resp, err := client.Do(req)
	if err != nil {
		return nil, setupFailed
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.ContentLength != pin.archiveSize {
		return nil, setupFailed
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, pin.archiveSize+1))
	if err != nil || int64(len(b)) != pin.archiveSize {
		return nil, setupFailed
	}
	return b, nil
}
func digest(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }

func unpack(b []byte, pin release) ([]byte, error) {
	if int64(len(b)) != pin.archiveSize || digest(b) != pin.archiveHash {
		return nil, notTrusted
	}
	input := bytes.NewReader(b)
	gz, err := gzip.NewReader(input)
	if err != nil {
		return nil, notTrusted
	}
	defer gz.Close()
	gz.Multistream(false)
	raw, err := io.ReadAll(io.LimitReader(gz, pin.binarySize+8193))
	if err != nil || input.Len() != 0 || int64(len(raw)) > pin.binarySize+8192 {
		return nil, notTrusted
	}
	tr := tar.NewReader(bytes.NewReader(raw))
	h, err := tr.Next()
	if err != nil || h.Name != "grai" || h.Typeflag != tar.TypeReg || h.Linkname != "" || h.Size != pin.binarySize || h.Mode != 0755 || len(h.PAXRecords) > 0 {
		return nil, notTrusted
	}
	data, err := io.ReadAll(tr)
	if err != nil || int64(len(data)) != pin.binarySize || digest(data) != pin.binaryHash {
		return nil, notTrusted
	}
	if _, err = tr.Next(); err != io.EOF {
		return nil, notTrusted
	}
	f, err := macho.NewFile(bytes.NewReader(data))
	if err != nil || f.Cpu != pin.cpu || f.Type != macho.TypeExec {
		return nil, notTrusted
	}
	return data, nil
}
func matches(path string, pin release) bool {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() != pin.binarySize {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, pin.binarySize+1))
	return err == nil && digest(b) == pin.binaryHash
}
func notarized(ctx context.Context, path string, pin release) bool {
	if !matches(path, pin) || !verified(ctx, path) {
		return false
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "--check-notarization", "-R=notarized", path)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	return cmd.Run() == nil
}
