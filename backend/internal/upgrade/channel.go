// Package upgrade implements the one-shot local migration protocol. The
// controller pins both processes independently. Only public certificates,
// approval summaries and challenges pass through the control descriptor.
package upgrade

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

var Denied = errors.New("TRANSFER_DENIED")

// Authority is provisioned independently at build time. An ordinary build
// without an upgrade controller is deliberately unable to accept a pairing.
var Authority string

const (
	Services = "grai-services-v1"
	Trackers = "gaterook-trackers-v1"
	History  = "gaterook-history-v1"
	Source   = "exporter"
	Target   = "importer"
	MaxFrame = 8 << 20
	MaxBatch = 64 << 20
)

type Hello struct {
	Role, Binary, Principal, Device string
	Cert                            []byte
}
type Grant struct {
	Version                                               int
	Purpose, Challenge, Destination, SourceHome, Endpoint string
	Sender, Receiver                                      Hello
	Expires                                               int64
	Rehearsal                                             bool
}
type Signed struct{ Data, Signature []byte }
type Approval struct {
	Plan, Operation, Instance string
	Count, Fields             int
}
type Permit struct {
	Binding, Phase, Nonce string
	Approval
}
type Channel struct {
	Grant               Grant
	Role, Home, Binding string
	Control             net.Conn
	conn                *tls.Conn
	signer              ed25519.PrivateKey
	peer                ed25519.PublicKey
	authority           ed25519.PublicKey
	seqIn, seqOut       int
	ctx                 context.Context
}

func Hash(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }
func Binary(path string) (string, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return "", Denied
	}
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() || before.Mode().Perm()&0022 != 0 || before.Size() <= 0 {
		return "", Denied
	}
	f, err := openProgram(path)
	if err != nil {
		return "", Denied
	}
	defer f.Close()
	return binaryDigest(path, before, f)
}

// A path lookup alone cannot pin the file actually being hashed. Compare
// both the descriptor and the current directory entry around the whole read.
func binaryDigest(path string, before os.FileInfo, f *os.File) (string, error) {
	same := func(now os.FileInfo, e error) bool {
		return e == nil && os.SameFile(before, now) && now.Mode() == before.Mode() && now.Size() == before.Size() && now.ModTime().Equal(before.ModTime())
	}
	if !same(f.Stat()) {
		return "", Denied
	}
	h := sha256.New()
	if n, e := io.Copy(h, io.LimitReader(f, before.Size())); e != nil || n != before.Size() || !same(f.Stat()) || !same(os.Lstat(path)) {
		return "", Denied
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
func Identity() (string, string, error) {
	h, e := os.Hostname()
	if e != nil || h == "" {
		return "", "", Denied
	}
	// Both peers also require the live, inherited socket pair on this host.
	return strconv.Itoa(os.Geteuid()), Hash([]byte(h)), nil
}
func Encode(v any) ([]byte, error) { return json.Marshal(v, json.Deterministic(true)) }
func Decode(raw []byte, v any) error {
	if json.Unmarshal(raw, v, json.RejectUnknownMembers(true)) != nil {
		return Denied
	}
	b, e := Encode(v)
	defer clear(b)
	if e != nil || !bytes.Equal(b, raw) {
		return Denied
	}
	return nil
}
func Write(w io.Writer, v any) error {
	b, e := Encode(v)
	defer clear(b)
	if e != nil || len(b) > MaxFrame {
		return Denied
	}
	if e = binary.Write(w, binary.BigEndian, uint32(len(b))); e != nil {
		return Denied
	}
	if n, e := w.Write(b); e != nil || n != len(b) {
		return Denied
	}
	return nil
}
func Read(r io.Reader, v any) error {
	var n uint32
	if binary.Read(r, binary.BigEndian, &n) != nil || n == 0 || n > MaxFrame {
		return Denied
	}
	b := make([]byte, n)
	defer clear(b)
	if _, e := io.ReadFull(r, b); e != nil {
		return Denied
	}
	return Decode(b, v)
}
func Sign(key ed25519.PrivateKey, v any) (Signed, error) {
	b, e := Encode(v)
	if e != nil {
		return Signed{}, Denied
	}
	return Signed{b, ed25519.Sign(key, b)}, nil
}
func Verify(key ed25519.PublicKey, s Signed, v any) error {
	if len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, s.Data, s.Signature) {
		return Denied
	}
	return Decode(s.Data, v)
}
func greeting(role string) (Hello, ed25519.PrivateKey, error) {
	exe, e := os.Executable()
	if e != nil {
		return Hello{}, nil, Denied
	}
	binaryID, e := Binary(exe)
	if e != nil {
		return Hello{}, nil, Denied
	}
	uid, device, e := Identity()
	if e != nil {
		return Hello{}, nil, Denied
	}
	public, priv, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		return Hello{}, nil, Denied
	}
	now := time.Now()
	tmpl := x509.Certificate{SerialNumber: big.NewInt(now.UnixNano()), DNSNames: []string{role + ".invalid"}, NotBefore: now.Add(-time.Minute), NotAfter: now.Add(10 * time.Minute), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageServerAuth}}
	cert, e := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, public, priv)
	return Hello{role, binaryID, uid, device, cert}, priv, e
}
func socket(fd uintptr) (net.Conn, error) {
	f := os.NewFile(fd, "migration")
	if f == nil {
		return nil, Denied
	}
	defer f.Close()
	c, e := net.FileConn(f)
	if e != nil {
		return nil, Denied
	}
	if _, ok := c.(*net.UnixConn); !ok {
		c.Close()
		return nil, Denied
	}
	return c, nil
}
func Open(ctx context.Context, role, purpose string, fd uintptr) (*Channel, error) {
	ctl, e := socket(fd)
	if e != nil {
		return nil, Denied
	}
	data, e := socket(fd + 1)
	if e != nil {
		ctl.Close()
		return nil, Denied
	}
	return OpenSockets(ctx, role, purpose, ctl, data, Authority)
}

// OpenSockets is also used by the workspace's in-process tracker receiver.
func OpenSockets(ctx context.Context, role, purpose string, ctl, data net.Conn, pin string) (*Channel, error) {
	key, e := hex.DecodeString(pin)
	if pin == "" {
		ctl.SetDeadline(time.Now().Add(10 * time.Second))
		if !trustedController() || Read(ctl, &key) != nil {
			ctl.Close()
			data.Close()
			return nil, Denied
		}
	}
	if e != nil || len(key) != ed25519.PublicKeySize || role != Source && role != Target {
		ctl.Close()
		data.Close()
		return nil, Denied
	}
	own, priv, e := greeting(role)
	if e != nil {
		ctl.Close()
		data.Close()
		return nil, Denied
	}
	ok := false
	defer func() {
		if !ok {
			clear(priv)
			ctl.Close()
			data.Close()
		}
	}()
	var auth Signed
	var g Grant
	ctl.SetDeadline(time.Now().Add(30 * time.Second))
	if Write(ctl, own) != nil || Read(ctl, &auth) != nil || Verify(key, auth, &g) != nil {
		return nil, Denied
	}
	exp := time.Unix(g.Expires, 0)
	if pin == "" && g.Rehearsal || g.Version != 1 || g.Purpose != purpose || len(g.Challenge) < 32 || !exp.After(time.Now()) || time.Until(exp) > 5*time.Minute || g.Sender.Role != Source || g.Receiver.Role != Target || !filepath.IsAbs(g.Destination) || !filepath.IsAbs(g.SourceHome) || g.SourceHome == g.Destination {
		return nil, Denied
	}
	if purpose == Services && g.Endpoint != "ep_default" || purpose != Services && (g.Endpoint != "" || purpose != Trackers && purpose != History) {
		return nil, Denied
	}
	me, peer, home := g.Sender, g.Receiver, g.SourceHome
	if role == Target {
		me, peer, home = g.Receiver, g.Sender, g.Destination
	}
	if me.Binary != own.Binary || !bytes.Equal(me.Cert, own.Cert) || bytes.Equal(peer.Cert, own.Cert) || me.Device != own.Device || peer.Device != own.Device || me.Principal != own.Principal || peer.Principal != own.Principal {
		return nil, Denied
	}
	cert, e := x509.ParseCertificate(peer.Cert)
	if e != nil {
		return nil, Denied
	}
	pub, isEd := cert.PublicKey.(ed25519.PublicKey)
	if !isEd {
		return nil, Denied
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	conf := &tls.Config{MinVersion: tls.VersionTLS13, SessionTicketsDisabled: true, Certificates: []tls.Certificate{{Certificate: [][]byte{own.Cert}, PrivateKey: priv}}, RootCAs: pool, ClientCAs: pool, ClientAuth: tls.RequireAndVerifyClientCert, ServerName: peer.Role + ".invalid",
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) != 1 || !bytes.Equal(cs.PeerCertificates[0].Raw, peer.Cert) {
				return Denied
			}
			return nil
		}}
	data.SetDeadline(exp)
	ctl.SetDeadline(exp)
	var conn *tls.Conn
	if role == Source {
		conn = tls.Client(data, conf)
	} else {
		conn = tls.Server(data, conf)
	}
	if conn.HandshakeContext(ctx) != nil {
		return nil, Denied
	}
	binding := Hash(auth.Data)
	ch := &Channel{Grant: g, Role: role, Home: home, Binding: binding, Control: ctl, conn: conn, signer: priv, peer: pub, authority: key, ctx: ctx}
	ok = true
	return ch, nil
}
func (c *Channel) Close() { c.Control.Close(); c.conn.Close(); clear(c.signer) }
func (c *Channel) Fresh() error {
	if c.ctx.Err() != nil || time.Now().Unix() >= c.Grant.Expires {
		return Denied
	}
	return nil
}

// Check consults the controller again under the live operation. A decision
// for another version, plan, phase or channel cannot grant this request.
func (c *Channel) Check(phase string, a Approval) error {
	if c.Fresh() != nil {
		return Denied
	}
	p := Permit{Binding: c.Binding, Phase: phase, Nonce: rand.Text(), Approval: a}
	var s Signed
	var got Permit
	if Write(c.Control, p) != nil || Read(c.Control, &s) != nil || Verify(c.authority, s, &got) != nil || p != got {
		return Denied
	}
	return c.Fresh()
}

type frame struct {
	Binding, From, Kind string
	Seq                 int
	Content             []byte
}

func (c *Channel) Send(kind string, v any) error {
	if c.Fresh() != nil {
		return Denied
	}
	b, e := Encode(v)
	defer clear(b)
	if e != nil {
		return Denied
	}
	c.seqOut++
	s, e := Sign(c.signer, frame{c.Binding, c.Role, kind, c.seqOut, b})
	defer clear(s.Data)
	if e != nil {
		return Denied
	}
	return Write(c.conn, s)
}
func (c *Channel) Receive(kind string, v any) error {
	var s Signed
	var f frame
	if c.Fresh() != nil || Read(c.conn, &s) != nil {
		return Denied
	}
	defer clear(s.Data)
	if Verify(c.peer, s, &f) != nil {
		return Denied
	}
	defer clear(f.Content)
	c.seqIn++
	if f.Binding != c.Binding || f.From == c.Role || f.From != Target && f.From != Source || f.Kind != kind || f.Seq != c.seqIn || c.Fresh() != nil {
		return Denied
	}
	return Decode(f.Content, v)
}
func (c *Channel) FinishSending() error { return c.conn.CloseWrite() }
func (c *Channel) RequireEnd() error {
	var b [1]byte
	n, e := c.conn.Read(b[:])
	if n != 0 || e != io.EOF {
		return Denied
	}
	return c.Fresh()
}
