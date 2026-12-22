package grai

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSetupBoundary(t *testing.T) {
	for _, s := range []string{"http://release-assets.githubusercontent.com/", "https://example.org/", "https://release-assets.githubusercontent.com:8443/path", "https://a@release-assets.githubusercontent.com/", "https://objects.githubusercontent.com.evil.test/"} {
		u, e := url.Parse(s)
		if e != nil || trustedRedirect(u) {
			t.Fatal("accepted redirect", s)
		}
	}
	if runtime.GOOS != "darwin" {
		return
	}
	dir := t.TempDir()
	lock, e := setupLock(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer lock.Close()
	if other, e := setupLock(dir); e == nil {
		other.Close()
		t.Fatal("concurrent installation")
	}
}
func archived(t *testing.T, headers ...tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, h := range headers {
		if h.Typeflag == tar.TypeReg {
			h.Size = 3
		}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if h.Typeflag == tar.TypeReg {
			tw.Write([]byte("cli"))
		}
	}
	tw.Close()
	gz.Close()
	return buf.Bytes()
}

func TestArchive(t *testing.T) {
	reg, link := byte(tar.TypeReg), byte(tar.TypeSymlink)
	for _, bad := range [][]byte{
		nil, archived(t),
		archived(t, tar.Header{Name: "grai", Typeflag: link, Linkname: "outside"}),
		archived(t, tar.Header{Name: "../grai", Typeflag: reg}, tar.Header{Name: "/grai", Typeflag: reg}, tar.Header{Name: "bin/grai", Typeflag: reg}),
	} {
		if _, err := unpack(bad); err == nil {
			t.Fatal("accepted an unsafe archive")
		}
	}
	data, err := unpack(archived(t, tar.Header{Name: "LICENSE", Typeflag: reg}, tar.Header{Name: "grai", Typeflag: reg}))
	if err != nil || string(data) != "cli" {
		t.Fatal(err)
	}
}

func TestReleaseSignature(t *testing.T) {
	private, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(&private.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	key := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	sums := []byte("aa  grai-1.0.0-darwin-arm64.tar.gz\nbb  other\n")
	hash := sha256.Sum256(sums)
	raw, err := rsa.SignPKCS1v15(nil, private, crypto.SHA256, hash[:])
	if err != nil {
		t.Fatal(err)
	}
	line := "grai-2026 rsa-pkcs1v15-sha256 " + base64.StdEncoding.EncodeToString(raw) + "\n"
	const format = "grai-signature v1\n"
	// While GRAI changes its key, both keys sign a release.
	for _, good := range []string{format + line, format + "grai-2030 rsa-pkcs1v15-sha256 AAAA\n" + line} {
		if !signed(sums, []byte(good), key) {
			t.Fatal("refused a signed release")
		}
	}
	for _, bad := range []string{"", line, format, "grai-signature v2\n" + line, format + strings.Replace(line, "2026", "2030", 1), format + strings.Replace(line, "sha256 ", "sha1 ", 1), format + "grai-2026 rsa-pkcs1v15-sha256 AAAA\n"} {
		if signed(sums, []byte(bad), key) {
			t.Fatalf("accepted %q", bad)
		}
	}
	if signed(append(sums, '\n'), []byte(format+line), key) || signed(sums, []byte(format+line), releaseKey) {
		t.Fatal("accepted changed checksums or another key")
	}
	if checksum(sums, "grai-1.0.0-darwin-arm64.tar.gz") != "aa" || checksum(sums, "grai") != "" || checksum(append(sums, sums...), "other") != "" {
		t.Fatal("unexpected checksum entry")
	}
}

// Exercise the real installer in an empty, owner-only home: a first
// installation, a removed CLI, an update, and a removal with and without the
// data. The test starts every daemon itself, with a key file, before GateRook
// can. No login Keychain entry or AI app of this Mac is touched.
func TestInstallsUpdatesAndRestores(t *testing.T) {
	if runtime.GOOS != "darwin" || os.Getenv("GATEROOK_TEST_GRAI_DOWNLOAD") != "1" {
		t.Skip("requires macOS and network access")
	}
	root, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// A socket path has a limit of about 100 bytes, which t.TempDir exceeds.
	home, err := os.MkdirTemp(root, "g-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(home)
	t.Setenv("HOME", home)
	profile := filepath.Join(home, "workspace")
	if err = os.Mkdir(profile, 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()
	exe, shared := command(home), filepath.Join(home, ".grai")
	run := func(args ...string) {
		t.Helper()
		cmd := cli(ctx, exe, home, args...)
		cmd.Env = append(cmd.Env, "GRAI_KEYSTORE=file", "GRAI_NO_AUTO_UPDATE=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(args, err, string(out))
		}
	}
	defer func() {
		if !absent(filepath.Join(shared, "run", "daemon.sock")) {
			run("stop")
		}
	}()
	start := func() {
		t.Helper()
		run("daemon")
		data, err := os.ReadFile(filepath.Join(shared, "vault", "keyring.json"))
		if err != nil || strings.Contains(string(data), "keychain") {
			t.Fatal("the test daemon does not use a key file", err)
		}
	}
	connect := func(want ...string) Status {
		t.Helper()
		var steps []string
		s := Connect(ctx, profile, func(s Status) { steps = append(steps, s.Message) })
		if s.State != "ready" || !slices.Equal(steps, want) {
			t.Fatal(s, steps)
		}
		var grants []grant
		if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) || len(grants) != 1 || !authorized(grants) {
			t.Fatal("expected one workspace client")
		}
		return s
	}
	setup := func() {
		t.Helper()
		if err := install(ctx, profile); err != nil {
			t.Fatal(err)
		}
		start()
	}

	setup()
	if st, err := os.Lstat(exe); err != nil || st.Mode().Perm() != 0755 || !verified(ctx, exe) || !notarized(ctx, exe) {
		t.Fatal("untrusted installation")
	}
	first := connect()
	connect()

	// The file is gone and its daemon still runs.
	if err = os.Remove(exe); err != nil {
		t.Fatal(err)
	}
	connect("Installing GRAI…")

	if old := os.Getenv("GATEROOK_TEST_OLD_GRAI"); old != "" {
		// An older copy of the CLI beside the newer daemon.
		data, err := os.ReadFile(old)
		if err != nil || os.Remove(exe) != nil || os.WriteFile(exe, data, 0755) != nil {
			t.Fatal("old release", err)
		}
		if s := status(ctx, profile); s.State != "outdated" {
			t.Fatal(s)
		}
		if s := connect("Updating GRAI…"); s.Version != first.Version {
			t.Fatal(s)
		}
	}

	// `grai uninstall` removes the CLI and the run directory.
	run("stop")
	if err = errors.Join(os.Remove(exe), os.RemoveAll(filepath.Join(shared, "run"))); err != nil {
		t.Fatal(err)
	}
	setup()
	connect()
	// `grai uninstall --purge` also removes the data.
	run("stop")
	if err = errors.Join(os.Remove(exe), os.RemoveAll(shared)); err != nil {
		t.Fatal(err)
	}
	setup()
	connect()

	entries, err := os.ReadDir(filepath.Dir(exe))
	if err != nil || len(entries) != 1 {
		t.Fatal("left temporary files", entries, err)
	}
}

func TestTransitionCLIAndOwnerTransfer(t *testing.T) {
	v := cliVersion{Version: "0.7.1", GateRookImport: "gate-v132-v1"}
	if !v.supportsImport() || v.outdated() {
		t.Fatal("matching capability")
	}
	for _, bad := range []cliVersion{{Version: "1.0.0"}, {Version: "1.0.0", GateRookImport: "old"}, {Version: "1.0.0", GateRookImport: v.GateRookImport, ExtraUpdateKeys: true}} {
		if bad.supportsImport() {
			t.Fatal("accepted incompatible CLI")
		}
	}
	release, ok := PauseStartup(t.Context())
	if !ok {
		t.Fatal("pause")
	}
	defer release()
	if _, _, _, _, state := installation(t.Context(), "", false); state.State != "offline" {
		t.Fatal("attempted automatic startup")
	}
	if runtime.GOOS == "darwin" {
		profile, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil || os.Chmod(profile, 0700) != nil {
			t.Fatal(err)
		}
		if err := install(t.Context(), profile); !errors.Is(err, setupBusy) {
			t.Fatal("installed GRAI during a transfer", err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, ok := PauseStartup(ctx); ok {
		t.Fatal("cancelled reservation")
	}
}

func TestTransitionCLIPin(t *testing.T) {
	prev, size := BundledDigest, BundledSize
	defer func() { BundledDigest, BundledSize = prev, size }()
	core, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(filepath.Dir(core), "transition")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	BundledDigest, BundledSize = digest([]byte("fixture")), "7"
	if _, err := bundledCLI(); err == nil {
		t.Fatal("accepted a missing bundle")
	}
	if err := os.WriteFile(filepath.Join(dir, "grai"), []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	if data, err := bundledCLI(); err != nil || string(data) != "fixture" {
		t.Fatal(err)
	}
	for _, s := range []string{"", "0", "-1", "6", "8", "134217729", "bad"} {
		BundledSize = s
		if _, err := bundledCLI(); err == nil {
			t.Fatal("invalid CLI length", s)
		}
	}
	BundledDigest, BundledSize = digest([]byte("changed")), "7"
	if _, err := bundledCLI(); err == nil {
		t.Fatal("invalid digest")
	}
}
