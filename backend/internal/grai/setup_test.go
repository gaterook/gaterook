package grai

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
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
	if fresh(time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)) || fresh(time.Date(2027, 3, 21, 0, 0, 0, 0, time.UTC)) {
		t.Fatal("stale pin")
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
func TestUnsafeArchive(t *testing.T) {
	for _, name := range []string{"../grai", "/grai", "grai"} {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		if err := tw.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeSymlink, Linkname: "outside"}); err != nil {
			t.Fatal(err)
		}
		tw.Close()
		gz.Close()
		pin := release{archiveSize: int64(buf.Len()), archiveHash: digest(buf.Bytes())}
		if _, e := unpack(buf.Bytes(), pin); e == nil {
			t.Fatal("bad entry", name)
		}
		buf.Bytes()[5] ^= 1
		if _, e := unpack(buf.Bytes(), pin); e == nil {
			t.Fatal("bad hash")
		}
	}
}

// This optional check validates the release bytes without installing them,
// starting the CLI or contacting the shared GRAI daemon.
func TestPinnedRelease(t *testing.T) {
	base := os.Getenv("GATEROOK_TEST_GRAI_ARCHIVES")
	online := os.Getenv("GATEROOK_TEST_GRAI_DOWNLOAD") == "1"
	if base == "" && !online {
		t.Skip("select a release artifact directory or opt into the network test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
	defer cancel()
	for _, pin := range pins {
		var b []byte
		var err error
		if online {
			b, err = download(ctx, pin)
		} else {
			b, err = os.ReadFile(filepath.Join(base, fmt.Sprintf("grai-%s-darwin-%s.tar.gz", version, pin.arch)))
		}
		if err != nil {
			t.Fatal(pin.arch, err)
		}
		exe, err := unpack(b, pin)
		if err != nil {
			t.Fatal(pin.arch, err)
		}
		if runtime.GOOS == "darwin" {
			scratch, err := filepath.Abs("../../../ai")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(scratch, 0700); err != nil {
				t.Fatal(err)
			}
			tmp, err := os.MkdirTemp(scratch, "pin-")
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(tmp)
			path := filepath.Join(tmp, "grai")
			if err := os.WriteFile(path, exe, 0700); err != nil {
				t.Fatal(err)
			}
			if !notarized(ctx, path, pin) {
				t.Fatal(pin.arch, "identity or ticket failed")
			}
		}
	}
}

// Exercise the actual macOS installer in an empty, owner-only home.
// Only the disposable daemon uses the test keystore. No system installation,
// login Keychain entry or IDE configuration is created by this test.
func TestFreshAutomaticInstallation(t *testing.T) {
	if runtime.GOOS != "darwin" || os.Getenv("GATEROOK_TEST_GRAI_DOWNLOAD") != "1" {
		t.Skip("requires the signed macOS release and network access")
	}
	root, err := filepath.Abs("../../../ai")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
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
	ctx, cancel := context.WithTimeout(t.Context(), 55*time.Second)
	defer cancel()
	if err = ensure(ctx, profile); err != nil {
		t.Fatal(err)
	}
	exe := privateCLI(profile)
	first, err := os.Lstat(exe)
	if err != nil || !privatePath(exe, 0) || !notarized(ctx, exe, pins[runtime.GOARCH]) {
		t.Fatal("untrusted installation")
	}
	if !absent(filepath.Join(home, ".local")) || !absent(filepath.Join(home, ".grai")) {
		t.Fatal("changed shared state during setup")
	}
	if err = ensure(ctx, profile); err != nil {
		t.Fatal(err)
	}
	next, err := os.Lstat(exe)
	if err != nil || !os.SameFile(first, next) || first.ModTime() != next.ModTime() {
		t.Fatal("replaced an installed CLI")
	}
	run := func(args ...string) error {
		cmd := cli(ctx, exe, home, args...)
		cmd.Env = append(cmd.Env, "GRAI_KEYSTORE=file", "GRAI_NO_AUTO_UPDATE=1", "GRAI_HOME="+filepath.Join(home, ".grai"))
		return cmd.Run()
	}
	starts := 0
	defer func() {
		if starts > 0 {
			if err := run("stop"); err != nil {
				t.Error(err)
			}
		}
	}()
	_, _, state := running(home, profile, version, true, func(s *localStatus) bool {
		return readCLI(cli(ctx, exe, home, "status", "--json"), s)
	}, func() bool {
		if run("daemon") != nil {
			return false
		}
		starts++
		return true
	})
	if state.State != "" || starts != 1 {
		t.Fatal("startup", state)
	}
	for i := range 2 {
		s := Probe(ctx, profile)
		if s.State != "ready" || s.Count != 0 {
			t.Fatal(i, s)
		}
	}
	var grants []grant
	if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) || len(grants) != 1 || !authorized(grants) {
		t.Fatal("expected one workspace client")
	}
}

func TestTransitionCLIAndOwnerTransfer(t *testing.T) {
	v := cliVersion{Version: version, ProtocolVersion: 1, GateRookImport: "gate-v132-v1"}
	if !v.supportsImport() {
		t.Fatal("matching capability")
	}
	for _, bad := range []cliVersion{{Version: version, ProtocolVersion: 1}, {Version: version, ProtocolVersion: 1, GateRookImport: "old"}, {Version: version, ProtocolVersion: 1, GateRookImport: v.GateRookImport, ExtraUpdateKeys: true}} {
		if bad.supportsImport() {
			t.Fatal("accepted incompatible CLI")
		}
	}
	local := v
	local.Version += "+12.g1234abc"
	local.GateRookConsole = 1
	if !supportedBuild(local.Version, local.GateRookConsole) || local.supportsImport() {
		t.Fatal("embedded sign-in must not authorize a service transfer")
	}
	release, ok := PauseStartup(t.Context())
	if !ok {
		t.Fatal("pause")
	}
	defer release()
	if _, _, _, _, state := installation(t.Context(), "", false); state.State != "offline" {
		t.Fatal("attempted automatic startup")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, ok := PauseStartup(ctx); ok {
		t.Fatal("cancelled reservation")
	}
}

func TestTransitionCLIPin(t *testing.T) {
	if _, ok := pins[runtime.GOARCH]; !ok {
		t.Skip("unsupported host")
	}
	prev, size := BundledDigest, BundledSize
	defer func() { BundledDigest, BundledSize = prev, size }()
	BundledDigest, BundledSize = digest([]byte("fixture")), "7"
	p, ok := installPin()
	if !ok || p.binaryHash != BundledDigest || p.binarySize != 7 {
		t.Fatal("lost CLI pin")
	}
	if _, err := installerBytes(t.Context(), p); err == nil {
		t.Fatal("missing bundle used network fallback")
	}
	for _, s := range []string{"", "0", "-1", "134217729", "bad"} {
		BundledSize = s
		if _, ok := installPin(); ok {
			t.Fatal("invalid CLI length")
		}
	}
	BundledDigest, BundledSize = "../fake", "1"
	if _, ok := installPin(); ok {
		t.Fatal("invalid digest")
	}
}
