package grai

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

const (
	releases   = "https://github.com/gaterook/grai/releases"
	maxArchive = 128 << 20
	maxBinary  = 256 << 20
)

// GRAI signs the checksums of every release after 0.7.2 with this key. It comes
// with the application, never with a download. A download also needs the
// pinned Developer ID and Apple's notarization.
const releaseKeyID = "grai-2026"
const releaseKey = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAnxxgZzAR6vfpXAsjZOt9
aOARlFZufQI+9bHE23B35c2+ZtmdI4p05pu/QWwpzhGGz95ufCJLXCxxUwZOTS/Q
1r2FnCPJTb+QAiVX6LF1oxylijF+8yLxpHMmoPno//gXW+MOLMzxPnXTD5CVkuOB
h6q1ejQx9kUBnZwRyFV8eKDnV0q6DLOpfytF7HXzuGEtlVrzeEehYPCLHiHW1yL2
jVDMI71dj+p92wY/84xyxI16zNBVjjjp4knJtVAvmfzQ/hJR2HL5Ws09JG4syzMu
GhuNkAOl15F3V6M4YcM0dfqyy2NKIh2vAqasKNwLrwxFStpV2JseJKtdtOjA3r+z
dyYKqbtnjJHhCr1qhy+4Wwwe2VxH/i5OHvK51gc/Ix5lOufV8k3ozmeGiZtU6dCX
u1x5hrzXN4b8gon7iy0PnXvQhoAA3m6NAgx8uJsvgD6Po5o2fQuhi8eSPBhZjh8Z
I56nm6lAQqFvwfI4kdl9g5NskOlalAp2/KaS9jPn+lSpOAWEL2MMWW3Gu3UjJ9/E
WOjjwpDxKA9wFIMpomUsnKXrTLTZ/liorLqb0aK6d5COKQ1aUeHy39J8IQbw4VAH
l6dgo+8HToUAQA1hEdR2FU8nCknDFCd+I/hBTaANKmlZ+SweFUcBMPhduAf2dsA/
/5sJYnUB4uCQvstl4XTXWIUCAwEAAQ==
-----END PUBLIC KEY-----
`

// Release 0.7.2 has no signature. These are the checksums of its archives.
var unsigned = map[string]string{
	"grai-0.7.2-darwin-arm64.tar.gz": "c0db50d238eed683e569c832b2eadadfce0c56381edc3728ec7a162611fc145e",
	"grai-0.7.2-darwin-amd64.tar.gz": "29865afe21542c633ee5e068e603a92c97ceb9e93c21ab11b9c7342d38e9b9c5",
}

var (
	setupFailed  = errors.New("GateRook could not download GRAI. Check your network connection. GateRook tries again automatically.")
	notTrusted   = errors.New("GateRook could not verify the GRAI release and did not install it. Retry later or install GRAI yourself.")
	notWritable  = errors.New("GateRook could not write GRAI to ~/.local/bin. Check the permissions of that folder and retry.")
	setupBusy    = errors.New("Another GRAI installation or service transfer is running. GateRook tries again automatically.")
	uninstalling = errors.New("GRAI is being uninstalled. GateRook tries again automatically.")
)

// A transition build brings its own reviewed CLI and never downloads one.
var BundledDigest, BundledSize string

func bundledCLI() ([]byte, error) {
	n, err := strconv.ParseInt(BundledSize, 10, 64)
	if err != nil || n <= 0 || n > maxArchive {
		return nil, notTrusted
	}
	core, err := os.Executable()
	if err != nil {
		return nil, notTrusted
	}
	f, err := os.Open(filepath.Join(filepath.Dir(core), "transition", "grai"))
	if err != nil {
		return nil, notTrusted
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, n+1))
	if err != nil || int64(len(data)) != n || digest(data) != BundledDigest {
		return nil, notTrusted
	}
	return data, nil
}

// install puts the newest GRAI release where GRAI's own installers put it, so
// that `grai update` and other AI apps find it. A running daemon keeps its old
// executable until GRAI replaces it at the next start.
func install(ctx context.Context, profile string) error {
	home, err := os.UserHomeDir()
	if runtime.GOOS != "darwin" || err != nil || !filepath.IsAbs(home) || !privatePath(profile, os.ModeDir) {
		return notTrusted
	}
	if !startup.TryRLock() {
		return setupBusy
	}
	defer startup.RUnlock()
	lock, err := setupLock(profile)
	if err != nil {
		return setupBusy
	}
	defer lock.Close()
	if !absent(filepath.Join(home, ".grai", "run", "uninstalling")) {
		return uninstalling
	}
	var binary []byte
	if BundledDigest != "" || BundledSize != "" {
		binary, err = bundledCLI()
	} else {
		binary, err = download(ctx)
	}
	if err != nil {
		return err
	}
	target := command(home)
	if os.MkdirAll(filepath.Dir(target), 0755) != nil {
		return notWritable
	}
	f, err := os.CreateTemp(filepath.Dir(target), ".grai-*")
	if err != nil {
		return notWritable
	}
	staged := f.Name()
	defer os.Remove(staged)
	_, err = f.Write(binary)
	if errors.Join(err, f.Chmod(0755), f.Sync(), f.Close()) != nil {
		return notWritable
	}
	var info cliVersion
	if !verified(ctx, staged) || !notarized(ctx, staged) || !readCLI(cli(ctx, staged, home, "version", "--json"), &info) || info.ExtraUpdateKeys || info.outdated() {
		return notTrusted
	}
	if absent(target) {
		// Never replace a file that appeared during the download.
		if err = os.Link(staged, target); os.IsExist(err) {
			return nil
		}
	} else {
		err = os.Rename(staged, target)
	}
	if err != nil {
		return notWritable
	}
	// GRAI's installers finish with this step. It records the installation and
	// points the entries that GRAI made in other AI apps at this CLI. GRAI works
	// without it, and `grai status` tells the person to repeat it.
	_ = cli(ctx, target, home, "clients", "refresh", "--from-installer", "--no-cli").Run()
	return nil
}

// download returns the CLI from the newest release.
func download(ctx context.Context) ([]byte, error) {
	version, err := latest(ctx)
	if err != nil {
		return nil, err
	}
	if older(version, minimum) {
		return nil, notTrusted
	}
	base := releases + "/download/v" + version + "/"
	name := "grai-" + version + "-darwin-" + runtime.GOARCH + ".tar.gz"
	sum := unsigned[name]
	if sum == "" {
		sums, err := fetch(ctx, base+"checksums.txt", 1<<20)
		if err != nil {
			return nil, err
		}
		signature, err := fetch(ctx, base+"checksums.txt.sig", 64<<10)
		if err != nil {
			return nil, err
		}
		if !signed(sums, signature, releaseKey) {
			return nil, notTrusted
		}
		if sum = checksum(sums, name); sum == "" {
			return nil, notTrusted
		}
	}
	archive, err := fetch(ctx, base+name, maxArchive)
	if err != nil {
		return nil, err
	}
	if digest(archive) != sum {
		return nil, notTrusted
	}
	return unpack(archive)
}

var releaseTag = regexp.MustCompile(`^https://github\.com/gaterook/grai/releases/tag/v([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6})$`)

// GitHub answers with a redirect to the newest stable release.
func latest(ctx context.Context) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, releases+"/latest", nil)
	if err != nil {
		return "", setupFailed
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return "", setupFailed
	}
	resp.Body.Close()
	tag := releaseTag.FindStringSubmatch(resp.Header.Get("Location"))
	if tag == nil {
		return "", setupFailed
	}
	return tag[1], nil
}

func trustedRedirect(u *url.URL) bool {
	return u.Scheme == "https" && u.User == nil && u.Fragment == "" && (u.Host == "release-assets.githubusercontent.com" || u.Host == "objects.githubusercontent.com")
}

func fetch(ctx context.Context, address string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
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
	if errors.Is(err, notTrusted) {
		return nil, notTrusted
	}
	if err != nil {
		return nil, setupFailed
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, notTrusted // The release is incomplete or has no signature.
	}
	if resp.StatusCode != http.StatusOK || resp.ContentLength > limit {
		return nil, setupFailed
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(b)) > limit {
		return nil, setupFailed
	}
	return b, nil
}

func digest(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }

// signed checks checksums.txt.sig: a format line, then "<key> <algorithm>
// <base64>" for each key that signed the exact bytes of checksums.txt.
func signed(sums, signature []byte, key string) bool {
	block, _ := pem.Decode([]byte(key))
	if block == nil {
		return false
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	public, ok := parsed.(*rsa.PublicKey)
	if err != nil || !ok {
		return false
	}
	lines := strings.Split(string(signature), "\n")
	if lines[0] != "grai-signature v1" {
		return false
	}
	sum := sha256.Sum256(sums)
	for _, line := range lines[1:] {
		field := strings.Split(line, " ")
		if len(field) != 3 || field[0] != releaseKeyID || field[1] != "rsa-pkcs1v15-sha256" {
			continue
		}
		raw, err := base64.StdEncoding.Strict().DecodeString(field[2])
		if err == nil && rsa.VerifyPKCS1v15(public, crypto.SHA256, sum[:], raw) == nil {
			return true
		}
	}
	return false
}

// checksum returns the only entry for name in the output of sha256sum.
func checksum(sums []byte, name string) string {
	found := ""
	for line := range strings.Lines(string(sums)) {
		field := strings.Fields(line)
		if len(field) != 2 || strings.TrimPrefix(field[1], "*") != name {
			continue
		}
		if found != "" {
			return ""
		}
		found = field[0]
	}
	return found
}

// unpack reads only the CLI from the root of a verified archive.
func unpack(archive []byte) ([]byte, error) {
	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return nil, notTrusted
	}
	defer gz.Close()
	tr := tar.NewReader(io.LimitReader(gz, maxBinary))
	for {
		h, err := tr.Next()
		if err != nil {
			return nil, notTrusted
		}
		if h.Name != "grai" {
			continue
		}
		data, err := io.ReadAll(tr)
		if err != nil || h.Typeflag != tar.TypeReg || len(data) == 0 {
			return nil, notTrusted
		}
		return data, nil
	}
}

func notarized(ctx context.Context, path string) bool {
	cmd := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "--check-notarization", "-R=notarized", path)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	return cmd.Run() == nil
}
