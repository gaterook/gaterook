//go:build darwin || linux

// Package broker pairs local peers. The controller sees no record payloads.
package broker

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"net"
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"golang.org/x/sys/unix"
)

type Program struct {
	Cmd    *exec.Cmd
	Hash   string
	Remote bool
}
type Endpoint struct {
	p       *Program
	Control net.Conn
}
type Session struct {
	Source, Target Endpoint
	Purpose        string
	Limit          int
	Destination    string
}

func Pair() (*os.File, *os.File, error) {
	// Darwin has no atomic SOCK_CLOEXEC. Hold the fork read lock through
	// both descriptor flags so unrelated children cannot inherit either end.
	syscall.ForkLock.RLock()
	defer syscall.ForkLock.RUnlock()
	fds, e := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if e != nil {
		return nil, nil, e
	}
	for _, fd := range fds {
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_SETFD, unix.FD_CLOEXEC); err != nil {
			unix.Close(fds[0])
			unix.Close(fds[1])
			return nil, nil, err
		}
	}
	return os.NewFile(uintptr(fds[0]), "local"), os.NewFile(uintptr(fds[1]), "remote"), nil
}
func Connect(p *Program, fd *os.File) (Endpoint, error) {
	local, remote, e := Pair()
	if e != nil {
		return Endpoint{}, e
	}
	defer local.Close()
	c, e := net.FileConn(local)
	if e != nil {
		remote.Close()
		return Endpoint{}, e
	}
	p.Cmd.ExtraFiles = append(p.Cmd.ExtraFiles, remote, fd)
	return Endpoint{p, c}, nil
}

func (s Session) trusted(rehearsal bool) bool {
	for _, side := range []struct {
		program *Program
		role    string
	}{{s.Source.p, upgrade.Source}, {s.Target.p, upgrade.Target}} {
		p := side.program
		if p == nil || p.Cmd == nil || p.Hash == "" {
			return false
		}
		pid := os.Getpid()
		if p.Remote {
			if p.Cmd.Process == nil || p.Cmd.Process.Signal(syscall.Signal(0)) != nil {
				return false
			}
			pid = p.Cmd.Process.Pid
		}
		if !rehearsal && !upgrade.TrustedExecution(pid, p.Cmd.Path, side.role, s.Purpose) {
			return false
		}
		hash, err := upgrade.Binary(p.Cmd.Path)
		if err != nil || hash != p.Hash {
			return false
		}
	}
	return true
}

func (s Session) Approve(ctx context.Context, key ed25519.PrivateKey, src string, expires time.Time, rehearsal bool, current func() error, record func(upgrade.Receipt) error) error {
	if s.Source.Control == nil || s.Target.Control == nil {
		return upgrade.Denied
	}
	defer s.Source.Control.Close()
	defer s.Target.Control.Close()
	if len(key) != ed25519.PrivateKeySize || current == nil || record == nil || s.Limit < -1 || s.Limit > 10000 {
		return upgrade.Denied
	}
	if s.Purpose != upgrade.Services && s.Purpose != upgrade.History && s.Purpose != upgrade.Trackers {
		return upgrade.Denied
	}
	stop := context.AfterFunc(ctx, func() { s.Source.Control.Close(); s.Target.Control.Close() })
	defer stop()
	// The transport expires at the whole second encoded in the signed grant.
	expires = time.Unix(expires.Unix(), 0)
	fresh := func() bool {
		return ctx.Err() == nil && time.Now().Before(expires) && current() == nil && ctx.Err() == nil && time.Now().Before(expires)
	}
	authorized := func() bool { return fresh() && s.trusted(rehearsal) && fresh() }
	if time.Until(expires) > 5*time.Minute || !authorized() {
		return upgrade.Denied
	}
	g := upgrade.Grant{Version: 1, Purpose: s.Purpose, Challenge: rand.Text() + rand.Text(), SourceHome: src, Destination: s.Destination, Expires: expires.Unix(), Rehearsal: rehearsal}
	if s.Purpose == upgrade.Services {
		g.Endpoint = "ep_default"
	}
	uid, device, e := upgrade.Identity()
	if e != nil {
		return e
	}
	for _, who := range []struct {
		ep    Endpoint
		hello *upgrade.Hello
		role  string
	}{{s.Source, &g.Sender, upgrade.Source}, {s.Target, &g.Receiver, upgrade.Target}} {
		who.ep.Control.SetDeadline(expires)
		if !rehearsal && who.ep.p.Remote && upgrade.Write(who.ep.Control, []byte(key.Public().(ed25519.PublicKey))) != nil {
			return upgrade.Denied
		}
		if upgrade.Read(who.ep.Control, who.hello) != nil || who.hello.Role != who.role || who.hello.Principal != uid || who.hello.Device != device || who.hello.Binary != who.ep.p.Hash {
			return upgrade.Denied
		}
	}
	if !authorized() {
		return upgrade.Denied
	}
	signed, e := upgrade.Sign(key, g)
	if e != nil || upgrade.Write(s.Source.Control, signed) != nil || upgrade.Write(s.Target.Control, signed) != nil {
		return upgrade.Denied
	}
	var approved upgrade.Approval
	nonces := map[string]bool{}
	for _, phase := range []string{"prepare", "release", "publish", "commit"} {
		ep := s.Source
		if phase == "prepare" || phase == "commit" {
			ep = s.Target
		}
		var p upgrade.Permit
		if upgrade.Read(ep.Control, &p) != nil || p.Binding != upgrade.Hash(signed.Data) || p.Phase != phase || !p.Approval.Valid() ||
			s.Limit >= 0 && p.Count != s.Limit || len(p.Nonce) < 16 || !upgrade.ID.MatchString(p.Nonce) || nonces[p.Nonce] {
			return upgrade.Denied
		}
		if phase == "prepare" {
			approved = p.Approval
		} else if approved != p.Approval {
			return upgrade.Denied
		}
		nonces[p.Nonce] = true
		if !authorized() {
			return upgrade.Denied
		}
		ok, e := upgrade.Sign(key, p)
		if e != nil || upgrade.Write(ep.Control, ok) != nil {
			return upgrade.Denied
		}
	}
	var signedReport upgrade.Signed
	var report upgrade.Report
	cert, e := x509.ParseCertificate(g.Receiver.Cert)
	if e != nil {
		return upgrade.Denied
	}
	pub, ok := cert.PublicKey.(ed25519.PublicKey)
	if !ok || upgrade.Read(s.Target.Control, &signedReport) != nil || upgrade.Verify(pub, signedReport, &report) != nil || report.Binding != upgrade.Hash(signed.Data) || !report.Receipt.Valid(s.Purpose, approved) || !fresh() {
		return upgrade.Denied
	}
	return record(report.Receipt)
}
