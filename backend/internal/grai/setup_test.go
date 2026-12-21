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
