//go:build unix

package grai

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

func testHome(t *testing.T) (string, string) {
	t.Helper()
	base, err := os.MkdirTemp("", "gr-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(base) })
	home, err := filepath.EvalSymlinks(base)
	if err != nil {
		t.Fatal(err)
	}
	profile := filepath.Join(home, "workspace")
	for _, dir := range []string{profile, ".grai/run", ".grai/vault"} {
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(home, dir)
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"grai.db", "vault/keyring.json"} {
		if err := os.WriteFile(filepath.Join(home, ".grai", name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return home, profile
}

func TestAutomaticRegistration(t *testing.T) {
	home, profile := testHome(t)
	shared := filepath.Join(home, ".grai")
	active := grant{ID: "cg_one", GrantID: "cg_one", Name: "GateRook", Endpoint: "default", EndpointID: "ep_default", Status: "active"}
	allow := func(grants []grant, first bool) bool {
		return registrationAllowed(profile, shared, "vault", grants, first)
	}
	if allow(nil, true) || allow([]grant{{}}, true) || allow([]grant{}, false) || !allow([]grant{}, true) {
		t.Fatal("invalid first-use decision")
	}
	if allow([]grant{}, true) || !allow([]grant{active}, false) {
		t.Fatal("repeated an uncertain registration or failed to recover active grant")
	}
	revoked := active
	revoked.Status = "revoked"
	replacement := active
	replacement.ID, replacement.GrantID = "cg_other", "cg_other"
	for _, grants := range [][]grant{{}, {revoked}, {active, revoked}, {replacement}} {
		if allow(grants, true) {
			t.Fatal("replaced or revoked registration accepted")
		}
	}
	if !allow([]grant{active}, true) || registrationAllowed(profile, shared, "other", []grant{active}, true) {
		t.Fatal("vault binding changed")
	}
	if err := os.WriteFile(registration(profile), []byte("tampered"), 0600); err != nil {
		t.Fatal(err)
	}
	if allow([]grant{active}, true) {
		t.Fatal("overwrote registration")
	}
}
func TestFirstRegistrationIsExclusive(t *testing.T) {
	home, profile := testHome(t)
	var wg sync.WaitGroup
	var count atomic.Int32
	for range 8 {
		wg.Go(func() {
			if registrationAllowed(profile, filepath.Join(home, ".grai"), "vault", []grant{}, true) {
				count.Add(1)
			}
		})
	}
	wg.Wait()
	if count.Load() != 1 {
		t.Fatal("first-use reservation count", count.Load())
	}
}

func TestRestoreDaemon(t *testing.T) {
	home, profile := testHome(t)
	shared := filepath.Join(home, ".grai")
	run := filepath.Join(shared, "run")
	sock := filepath.Join(run, "daemon.sock")
	started := false
	inspect := func(live *localStatus) bool {
		live.HomeDir, live.SocketPath, live.Version, live.ProtocolVersion = shared, sock, version, 1
		live.Running = &started
		live.PID, live.VaultID, live.Integrity.OK = 21, "vault", true
		return true
	}
	start := func() bool {
		started = true
		meta := daemonInfo{PID: 21, Instance: "one", Version: version, ProtocolVersion: 1, GoWorkers: true, PageApproval: true, Address: sock}
		raw, _ := json.Marshal(meta)
		if err := os.WriteFile(filepath.Join(run, "daemon.json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
		listener, err := net.Listen("unix", sock)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { listener.Close() })
		if err = os.Chmod(sock, 0600); err != nil {
			t.Fatal(err)
		}
		return true
	}
	if _, _, s := running(home, profile, true, inspect, start); s.State != "offline" || started {
		t.Fatal("started unknown home")
	}
	if !remember(registration(profile)+".home", homeKey(shared)) {
		t.Fatal("fixture")
	}
	if id, v, s := running(home, profile, false, inspect, start); s.State != "" || !started || id != "one" || v != "vault" {
		t.Fatal(s)
	}
	if _, _, s := running(home, profile, true, func(live *localStatus) bool { inspect(live); live.Integrity.OK = false; return true }, start); s.State != "unavailable" {
		t.Fatal("ignored integrity hold", s)
	}
	if err := os.WriteFile(filepath.Join(run, "daemon.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, s := running(home, profile, true, inspect, start); s.State != "incompatible" {
		t.Fatal("accepted malformed metadata")
	}
}

func TestRefuseChangedAndUninstalledHomes(t *testing.T) {
	home, profile := testHome(t)
	shared := filepath.Join(home, ".grai")
	if !remember(registration(profile), "seen") {
		t.Fatal("fixture")
	}
	if err := os.Rename(shared, shared+".old"); err != nil {
		t.Fatal(err)
	}
	inspect := func(*localStatus) bool { t.Fatal("inspected unsupported home"); return false }
	start := func() bool { t.Fatal("started unsupported home"); return false }
	if _, _, s := running(home, profile, true, inspect, start); s.State == "" || !absent(shared) {
		t.Fatal("recreated removed home")
	}
	if err := os.Symlink(shared+".old", shared); err != nil {
		t.Fatal(err)
	}
	if _, _, s := running(home, profile, true, inspect, start); s.State == "" {
		t.Fatal("followed a replaced home")
	}
}
