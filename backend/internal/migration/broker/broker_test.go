//go:build darwin || linux

package broker

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"errors"
	"math/big"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"golang.org/x/sys/unix"
)

func TestPairCloseOnExec(t *testing.T) {
	a, b, err := Pair()
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	defer b.Close()
	for _, f := range []*os.File{a, b} {
		flags, err := unix.FcntlInt(f.Fd(), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC == 0 {
			t.Fatalf("inheritable socket: %v", err)
		}
	}
}

func TestApprovalLifecycle(t *testing.T) {
	for _, fault := range []string{"none", "production", "missing-process", "expired", "stale", "revoked", "replaced", "replayed", "count", "destination", "operation", "fields", "report", "signature", "cancel"} {
		t.Run(fault, func(t *testing.T) { testApproval(t, fault) })
	}
}

func testApproval(t *testing.T, fault string) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	peer, receiver, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	tmpl := x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Minute)}
	cert, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, peer, receiver)
	if err != nil {
		t.Fatal(err)
	}
	uid, device, err := upgrade.Identity()
	if err != nil {
		t.Fatal(err)
	}
	makeEndpoint := func(name string) (Endpoint, net.Conn) {
		t.Helper()
		path := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(path, []byte(name), 0500); err != nil {
			t.Fatal(err)
		}
		ctl, client := net.Pipe()
		t.Cleanup(func() { client.Close() })
		return Endpoint{p: &Program{Cmd: &exec.Cmd{Path: path}, Hash: upgrade.Hash([]byte(name))}, Control: ctl}, client
	}
	from, src := makeEndpoint("source")
	to, dst := makeEndpoint("target")
	s := Session{Source: from, Target: to, Purpose: upgrade.Services, Destination: filepath.Dir(to.p.Cmd.Path), Limit: -1}
	expires := now.Add(time.Minute)
	switch fault {
	case "expired":
		expires = now.Add(-time.Second)
	case "stale":
		from.p.Hash = upgrade.Hash(nil)
	case "missing-process":
		from.p.Remote = true
	}
	var revoked, recorded atomic.Bool
	current := func() error {
		if revoked.Load() {
			return upgrade.Denied
		}
		return nil
	}
	done := make(chan error, 1)
	go func() {
		done <- s.Approve(ctx, key, filepath.Dir(from.p.Cmd.Path), expires, fault != "production", current, func(r upgrade.Receipt) error {
			recorded.Store(true)
			return nil
		})
	}()
	finish := func() {
		t.Helper()
		err := <-done
		if fault == "none" {
			if err != nil || !recorded.Load() {
				t.Fatalf("valid transfer refused: %v", err)
			}
		} else if !errors.Is(err, upgrade.Denied) || recorded.Load() {
			t.Fatalf("expected refusal without recording, got %v, recorded %t", err, recorded.Load())
		}
	}
	switch fault {
	case "production", "missing-process", "expired", "stale":
		if upgrade.Read(src, &upgrade.Signed{}) == nil {
			t.Fatal("untrusted endpoint received a grant")
		}
		finish()
		return
	}
	for _, side := range []struct {
		control    net.Conn
		role, hash string
	}{{src, upgrade.Source, from.p.Hash}, {dst, upgrade.Target, to.p.Hash}} {
		if err = upgrade.Write(side.control, upgrade.Hello{Role: side.role, Binary: side.hash, Principal: uid, Device: device, Cert: cert}); err != nil {
			t.Fatal(err)
		}
	}
	var a, b upgrade.Signed
	var grant upgrade.Grant
	if upgrade.Read(src, &a) != nil || upgrade.Read(dst, &b) != nil || upgrade.Verify(pub, a, &grant) != nil || upgrade.Verify(pub, b, &grant) != nil ||
		upgrade.Hash(a.Data) != upgrade.Hash(b.Data) || !grant.Rehearsal {
		t.Fatal("invalid session grant")
	}
	binding := upgrade.Hash(a.Data)
	approval := upgrade.Approval{Plan: upgrade.Hash([]byte("plan")), Operation: "operation", Instance: "destination", Count: 1, Fields: 1}
	firstNonce := ""
	for _, phase := range []string{"prepare", "release", "publish", "commit"} {
		ctl := src
		if phase == "prepare" || phase == "commit" {
			ctl = dst
		}
		p := upgrade.Permit{Binding: binding, Phase: phase, Nonce: rand.Text(), Approval: approval}
		if phase == "prepare" {
			firstNonce = p.Nonce
		}
		deny := phase == "release"
		if deny {
			switch fault {
			case "count":
				p.Count++
			case "destination":
				p.Instance = "other"
			case "operation":
				p.Operation = "other"
			case "fields":
				p.Fields++
			case "replayed":
				p.Nonce = firstNonce
			case "revoked":
				revoked.Store(true)
			case "replaced":
				if err = os.Rename(to.p.Cmd.Path, to.p.Cmd.Path+".old"); err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(to.p.Cmd.Path, []byte("changed"), 0500); err != nil {
					t.Fatal(err)
				}
			case "cancel":
				cancel()
			default:
				deny = false
			}
		}
		if err = upgrade.Write(ctl, p); err != nil && fault != "cancel" {
			t.Fatal(err)
		}
		var token upgrade.Signed
		err = upgrade.Read(ctl, &token)
		if deny {
			if err == nil {
				t.Fatal("unexpected permit after invalidation")
			}
			finish()
			return
		}
		var signed upgrade.Permit
		if err != nil || upgrade.Verify(pub, token, &signed) != nil || signed != p {
			t.Fatalf("invalid %s permit", phase)
		}
	}
	r := upgrade.Receipt{Purpose: s.Purpose, Plan: approval.Plan, Operation: approval.Operation, Instance: approval.Instance, Inventory: 1, Disabled: 1, Credentials: 1}
	if fault == "report" {
		r.Operation = "wrong"
	}
	if fault == "signature" {
		receiver = key
	}
	proof, err := upgrade.Sign(receiver, upgrade.Report{Binding: binding, Receipt: r})
	if err != nil {
		t.Fatal(err)
	}
	if err = upgrade.Write(dst, proof); err != nil {
		t.Fatal(err)
	}
	finish()
}
