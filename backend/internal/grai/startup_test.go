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

// daemon is a GRAI installation whose CLI and daemon the test controls.
type daemon struct {
	t                           *testing.T
	home, profile, cli          string
	shared, run, sock           string
	meta                        daemonInfo
	listener                    net.Listener
	running, broken, incomplete bool
	starts                      int
}

func testDaemon(t *testing.T) *daemon {
	home, profile := testHome(t)
	shared := filepath.Join(home, ".grai")
	run := filepath.Join(shared, "run")
	d := &daemon{t: t, home: home, profile: profile, cli: "0.8.0", shared: shared, run: run, sock: filepath.Join(run, "daemon.sock")}
	t.Cleanup(d.stop)
	return d
}

func (d *daemon) stop() {
	if d.listener != nil {
		d.listener.Close()
		d.listener = nil
	}
	d.running = false
}

func (d *daemon) launch(version string) {
	d.t.Helper()
	d.stop()
	os.Remove(d.sock)
	for _, dir := range []string{d.run, filepath.Join(d.shared, "vault")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			d.t.Fatal(err)
		}
	}
	for _, name := range []string{"grai.db", "vault/keyring.json"} {
		if path := filepath.Join(d.shared, name); absent(path) && os.WriteFile(path, []byte("new"), 0600) != nil {
			d.t.Fatal(name)
		}
	}
	d.meta = daemonInfo{PID: 21 + d.starts, Instance: "one", Version: version, GateRookConsole: 1, PageApproval: true, Address: d.sock}
	d.write()
	listener, err := net.Listen("unix", d.sock)
	if err != nil || os.Chmod(d.sock, 0600) != nil {
		d.t.Fatal(err)
	}
	d.listener, d.running = listener, true
}

func (d *daemon) write() {
	raw, err := json.Marshal(d.meta)
	if err != nil || os.WriteFile(filepath.Join(d.run, "daemon.json"), raw, 0600) != nil {
		d.t.Fatal("metadata")
	}
}

func (d *daemon) open(first bool) Status {
	meta, vault, s := running(d.home, d.profile, d.cli, first, func(live *localStatus) bool {
		live.HomeDir, live.SocketPath, live.Version = d.shared, d.sock, d.cli
		live.Running = &d.running
		live.Integrity.OK = !d.incomplete
		if d.running {
			live.PID, live.VaultID, live.Instance, live.Version = d.meta.PID, "vault", d.meta.Instance, d.meta.Version
		}
		return true
	}, func() bool {
		d.starts++
		if d.broken {
			return false
		}
		d.launch(d.cli)
		return true
	})
	if s.State == "" && (meta != d.meta || vault != "vault") {
		d.t.Fatal("returned another daemon", meta)
	}
	return s
}

func (d *daemon) want(state string, starts int) {
	d.t.Helper()
	if s := d.open(true); s.State != state || d.starts != starts {
		d.t.Fatalf("state %q after %d starts, want %q after %d: %s", s.State, d.starts, state, starts, s.Message)
	}
}

func TestStartsAndReplacesDaemon(t *testing.T) {
	d := testDaemon(t)
	d.want("", 1)
	d.want("", 1)
	// A crash leaves the socket and the metadata behind.
	d.running = false
	d.want("", 2)
	// The CLI was updated under a running daemon.
	d.cli = "0.9.0"
	d.want("", 3)
	// Another copy of GRAI can run a newer daemon.
	d.launch("0.10.0")
	d.want("", 3)
	d.incomplete = true
	d.want("unavailable", 3)
	d.incomplete = false
	// GRAI itself decides what to do with metadata that it did not write.
	if err := os.WriteFile(filepath.Join(d.run, "daemon.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	d.want("", 4)
	d.running, d.broken = false, true
	d.want("offline", 5)
}

func TestReadOnlyProbeStartsNothing(t *testing.T) {
	d := testDaemon(t)
	d.profile = ""
	if s := d.open(false); s.State != "offline" || d.starts != 0 {
		t.Fatal("started GRAI", s)
	}
}

func TestStartsAfterUninstall(t *testing.T) {
	d := testDaemon(t)
	// `grai uninstall` keeps the data and removes the run directory.
	if err := os.Mkdir(filepath.Join(d.run, "uninstalling"), 0700); err != nil {
		t.Fatal(err)
	}
	d.want("offline", 0)
	if err := os.RemoveAll(d.run); err != nil {
		t.Fatal(err)
	}
	d.want("", 1)
	// `grai uninstall --purge` and a deleted folder leave no data.
	d.stop()
	if err := os.RemoveAll(d.shared); err != nil {
		t.Fatal(err)
	}
	if s := d.open(false); s.State != "offline" || d.starts != 1 || !absent(d.shared) {
		t.Fatal("an agent set up a new home", s)
	}
	d.want("", 2)
	// Never guess about data that is partly gone.
	if err := os.Remove(filepath.Join(d.shared, "vault", "keyring.json")); err != nil {
		t.Fatal(err)
	}
	d.want("incompatible", 2)
}

func TestRefusesReplacedHome(t *testing.T) {
	d := testDaemon(t)
	if err := os.Rename(d.shared, d.shared+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(d.shared+".old", d.shared); err != nil {
		t.Fatal(err)
	}
	d.want("incompatible", 0)
	if err := os.Remove(filepath.Join(d.shared+".old", "grai.db")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(d.shared+".old", "vault", "keyring.json")); err != nil {
		t.Fatal(err)
	}
	d.want("offline", 0)
}

func TestDaemonMetadata(t *testing.T) {
	d := testDaemon(t)
	d.launch("0.8.0")
	path := filepath.Join(d.run, "daemon.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	read := func(prefix string) bool {
		if err := os.WriteFile(path, append([]byte("{"+prefix), raw[1:]...), 0600); err != nil {
			t.Fatal(err)
		}
		meta, ok := validMetadata(d.run)
		return ok && meta == d.meta
	}
	if !read(`"addedLater":{"any":[1]},`) {
		t.Fatal("refused a field of a later release")
	}
	if read(`"gateRookConsole":0,`) {
		t.Fatal("accepted conflicting capabilities")
	}
	d.meta.PageApproval = false
	d.write()
	if _, ok := validMetadata(d.run); ok {
		t.Fatal("accepted a daemon that takes approvals outside its page")
	}
}

func TestNewVaultForgetsRegistration(t *testing.T) {
	home, profile := testHome(t)
	shared := filepath.Join(home, ".grai")
	active := grant{ID: "cg_one", GrantID: "cg_one", Name: "GateRook", Endpoint: "default", EndpointID: "ep_default", Status: "active"}
	if !registrationAllowed(profile, shared, "vault", []grant{active}, true) {
		t.Fatal("fixture")
	}
	// The same vault keeps the decision, so a removed grant is not replaced.
	forgetReplaced(profile, "vault")
	forgetReplaced(profile, "")
	if registrationAllowed(profile, shared, "vault", []grant{}, true) {
		t.Fatal("replaced a removed grant")
	}
	db := filepath.Join(shared, "grai.db")
	if err := os.WriteFile(db+".new", []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(db+".new", db); err != nil {
		t.Fatal(err)
	}
	if registrationAllowed(profile, shared, "new", []grant{}, true) {
		t.Fatal("registered before the previous vault was forgotten")
	}
	forgetReplaced(profile, "new")
	revoked := active
	revoked.Status = "revoked"
	if registrationAllowed(profile, shared, "new", []grant{revoked}, true) {
		t.Fatal("ignored a revocation in the new vault")
	}
	forgetReplaced(profile, "newer")
	if !registrationAllowed(profile, shared, "newer", []grant{}, true) || registrationAllowed(profile, shared, "newer", []grant{}, true) {
		t.Fatal("expected one registration in a new vault")
	}
}
