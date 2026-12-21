package upgrade

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"regexp"
	"slices"
)

const Revision = "gate-v132-v1"

var ID = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")

type Field struct {
	OwnerKind, OwnerID, Pointer string
	Version                     int64
	Value                       []byte
}

// PolicyProof records a verified upper bound. It is never a client grant.
// Missing, restricted or incomplete policies do not authorize a service.
type PolicyProof struct {
	EnabledRoutes        int
	Restricted, ReadOnly bool
	Tools                []PolicyTool
	Digest               string
}
type PolicyTool struct {
	Name, Mode, Definition string
}
type Service struct {
	Policy                                    *PolicyProof `json:",omitempty"`
	Kind, ID, Name, Type, Environment, Reason string
	Version                                   int64
	Enabled                                   bool
	Config, Metadata, MCP                     []byte
	Fields                                    []Field
}
type Entry struct {
	Kind, ID, Type, Environment, Reason string
	Version                             int64
	Size, Fields                        int
	Digest                              string
}
type Manifest struct {
	Version, Schema                                                       int
	Namespace, Instance, Purpose, Endpoint, Mapping, Challenge, Operation string
	Entries                                                               []Entry
	Size                                                                  int
	Digest                                                                string
}
type Preview struct {
	Manifest Manifest
	Plan     string
}
type Report struct {
	Binding string
	Receipt Receipt
}
type Receipt struct {
	Purpose                                                                        string
	Plan, Operation, Instance                                                      string
	Inventory, Disabled, NeedsAction, AlreadyMapped, Blocked, Credentials, Renamed int
}
type record struct {
	Index int
	Data  []byte
}
type Batch struct {
	Manifest Manifest
	Records  [][]byte
}

func (b *Batch) Clear() {
	for _, raw := range b.Records {
		clear(raw)
	}
}
func (b *Batch) Add(e Entry, v any) error {
	data, err := Encode(v)
	if err != nil || len(data) > 2<<20 || len(b.Records) >= 10000 || b.Manifest.Size+len(data) > MaxBatch {
		clear(data)
		return Denied
	}
	e.Size = len(data)
	e.Digest = Hash(data)
	b.Records = append(b.Records, data)
	b.Manifest.Size += e.Size
	b.Manifest.Entries = append(b.Manifest.Entries, e)
	return nil
}
func digest(raw [][]byte) string {
	h := sha256.New()
	for _, p := range raw {
		binary.Write(h, binary.BigEndian, uint32(len(p)))
		h.Write(p)
	}
	return hex.EncodeToString(h.Sum(nil))
}
func (m Manifest) Valid(purpose, instance, challenge, endpoint string) bool {
	if m.Version != 1 || m.Schema != 132 || m.Purpose != purpose || m.Endpoint != endpoint || m.Instance != instance || m.Challenge != challenge || m.Mapping != Revision || !ID.MatchString(m.Namespace) || !ID.MatchString(instance) || !ID.MatchString(m.Operation) || len(m.Digest) != 64 || len(m.Entries) > 10000 {
		return false
	}
	seen := map[string]bool{}
	n := 0
	for _, e := range m.Entries {
		k := e.Kind + "/" + e.ID
		if !ID.MatchString(e.ID) || seen[k] || e.Size <= 0 || e.Size > 2<<20 || e.Fields < 0 || e.Fields > 256 || e.Version < 0 || len(e.Digest) != 64 {
			return false
		}
		if purpose == Services && e.Kind != "connection" || purpose == Trackers && e.Kind != "tracker" || purpose == History && !slices.Contains([]string{"scope", "account", "run", "workflow"}, e.Kind) {
			return false
		}
		seen[k] = true
		n += e.Size
	}
	return n == m.Size && n <= MaxBatch
}
func (m Manifest) Plan() string {
	b, e := Encode(m)
	if e != nil {
		return ""
	}
	return Hash(b)
}
func (m Manifest) approval() Approval {
	a := Approval{Plan: m.Plan(), Operation: m.Operation, Instance: m.Instance, Count: len(m.Entries)}
	for _, e := range m.Entries {
		a.Fields += e.Fields
	}
	return a
}

func (a Approval) Valid() bool {
	if a.Count < 0 || a.Count > 10000 || a.Fields < 0 || a.Fields > 256*a.Count || !ID.MatchString(a.Operation) || !ID.MatchString(a.Instance) || len(a.Plan) != 64 {
		return false
	}
	digest, err := hex.DecodeString(a.Plan)
	return err == nil && hex.EncodeToString(digest) == a.Plan
}

// The controller and exporter validate the same totals, including bounds
// before addition. The approval binds the destination and operation as
// well as the exact signed manifest, without exposing individual rows.
func (r Receipt) Valid(purpose string, a Approval) bool {
	if !a.Valid() || r.Purpose != purpose || r.Plan != a.Plan || r.Operation != a.Operation || r.Instance != a.Instance || r.Inventory != a.Count {
		return false
	}
	for _, n := range []int{r.Disabled, r.NeedsAction, r.AlreadyMapped, r.Blocked, r.Renamed} {
		if n < 0 || n > a.Count {
			return false
		}
	}
	fresh := r.Disabled + r.NeedsAction
	if fresh+r.AlreadyMapped+r.Blocked != r.Inventory || r.Credentials < 0 || r.Credentials > a.Fields || r.Credentials > fresh*256 || r.Renamed > fresh {
		return false
	}
	switch purpose {
	case Services:
		return true
	case Trackers:
		return r.Renamed == 0 && a.Fields <= a.Count && r.Credentials <= fresh
	case History:
		return r.Renamed == 0 && a.Fields == 0
	default:
		return false
	}
}

func (s *Service) Entry() Entry {
	return Entry{Kind: s.Kind, ID: s.ID, Type: s.Type, Environment: s.Environment, Reason: s.Reason, Version: s.Version, Fields: len(s.Fields)}
}
func (s *Service) Clear() {
	for _, f := range s.Fields {
		clear(f.Value)
	}
	clear(s.Config)
	clear(s.MCP)
	clear(s.Metadata)
}
func (c *Channel) Export(b *Batch, check func() error) (Receipt, error) {
	fail := Receipt{}
	var instance string
	if c.Role != Source || c.Receive("destination", &instance) != nil {
		return fail, Denied
	}
	m := &b.Manifest
	m.Version = 1
	m.Operation = rand.Text()
	m.Purpose = c.Grant.Purpose
	m.Instance = instance
	m.Challenge = c.Grant.Challenge
	m.Endpoint = c.Grant.Endpoint
	m.Mapping = Revision
	m.Digest = digest(b.Records)
	if !m.Valid(c.Grant.Purpose, instance, c.Grant.Challenge, c.Grant.Endpoint) || check() != nil || c.Send("inspect", m) != nil {
		return fail, Denied
	}
	approval := m.approval()
	var plan string
	if c.Receive("prepare", &plan) != nil || plan != approval.Plan || c.Check("release", approval) != nil || check() != nil {
		return fail, Denied
	}
	for i, data := range b.Records {
		if c.Send("stage", record{i, data}) != nil {
			return fail, Denied
		}
	}
	if c.Send("seal", m) != nil {
		return fail, Denied
	}
	var ack string
	if c.Receive("staged", &ack) != nil || ack != plan || check() != nil || c.Check("publish", approval) != nil || c.Send("commit", plan) != nil || c.FinishSending() != nil {
		return fail, Denied
	}
	var r Receipt
	if c.Receive("receipt", &r) != nil || c.RequireEnd() != nil || !r.Valid(m.Purpose, approval) {
		return fail, Denied
	}
	return r, nil
}

type Commit func(*Batch, func() error) (Receipt, error)

func (c *Channel) Import(instance string, inspect func(Manifest) error, commit Commit) error {
	var b Batch
	defer b.Clear()
	if c.Role != Target || c.Send("destination", instance) != nil || c.Receive("inspect", &b.Manifest) != nil {
		return Denied
	}
	m := b.Manifest
	approval := m.approval()
	plan := approval.Plan
	if !m.Valid(c.Grant.Purpose, instance, c.Grant.Challenge, c.Grant.Endpoint) || inspect(m) != nil || c.Check("prepare", approval) != nil || c.Send("prepare", plan) != nil {
		return Denied
	}
	for i, e := range m.Entries {
		var f record
		if c.Receive("stage", &f) != nil || f.Index != i || len(f.Data) != e.Size || Hash(f.Data) != e.Digest {
			clear(f.Data)
			return Denied
		}
		b.Records = append(b.Records, f.Data)
	}
	var final Manifest
	var req string
	if c.Receive("seal", &final) != nil || final.Plan() != plan || !bytes.Equal([]byte(m.Digest), []byte(digest(b.Records))) || c.Send("staged", plan) != nil || c.Receive("commit", &req) != nil || req != plan || c.RequireEnd() != nil {
		return Denied
	}
	r, e := commit(&b, func() error { return c.Check("commit", approval) })
	if e != nil || !r.Valid(m.Purpose, approval) {
		return Denied
	}
	proof, e := Sign(c.signer, Report{c.Binding, r})
	if e != nil || Write(c.Control, proof) != nil || c.Send("receipt", r) != nil {
		return Denied
	}
	return c.FinishSending()
}
