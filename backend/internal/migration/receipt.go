package migration

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/store"
)

// This channel carries only a sanitized GRAI result. The original issuer
// signs an exact JSON envelope comprising the binding and the receipt.
// Trust comes from independently paired local peers, never this message.
type Binding struct {
	Purpose   string    `json:"purpose"`
	Issuer    string    `json:"issuer"`
	Recipient string    `json:"recipient"`
	Device    string    `json:"device"`
	Principal string    `json:"principal"`
	Challenge string    `json:"challenge"`
	Expires   time.Time `json:"expires"`
}

type Transfer struct {
	MigrationID       string `json:"migrationId"`
	SourceNamespace   string `json:"sourceNamespace"`
	PlanRef           string `json:"planRef"`
	MappingRevision   string `json:"mappingRevision"`
	TargetInstanceRef string `json:"targetInstanceRef"`
}

type Totals struct {
	Inventory     int `json:"inventory"`
	Active        int `json:"active"`
	Disabled      int `json:"disabled"`
	NeedsAction   int `json:"needs_action"`
	AlreadyMapped int `json:"already_mapped"`
	Blocked       int `json:"blocked"`
	Excluded      int `json:"explicitly_excluded"`
	Renamed       int `json:"renamed"`
	Errors        int `json:"errors"`
}

type Target struct {
	ID      string `json:"id"`
	Version string `json:"version"`
}

type Credentials struct {
	Class string `json:"class"`
	Count int64  `json:"count"`
}

type Controls struct {
	PolicyRef string `json:"policyRef"`
	Read      string `json:"read"`
	Write     string `json:"write"`
}

type ServiceRow struct {
	SourceKind    string      `json:"sourceKind"`
	SourceID      string      `json:"sourceId"`
	SourceVersion string      `json:"sourceVersion"`
	Target        *Target     `json:"target"`
	SafeName      string      `json:"safeName"`
	Renamed       bool        `json:"renamed"`
	Type          string      `json:"type"`
	Environment   *string     `json:"environment"`
	Credentials   Credentials `json:"credentials"`
	Controls      Controls    `json:"controls"`
	Disposition   string      `json:"disposition"`
	Prior         string      `json:"priorDisposition,omitempty"`
	Reason        string      `json:"reason"`
	Remediation   string      `json:"remediation"`
	Probe         string      `json:"probe"`
}

type receipt struct {
	Transfer
	Version    int          `json:"version"`
	Endpoint   string       `json:"endpoint"`
	EndpointID string       `json:"endpointId"`
	Counts     Totals       `json:"counts"`
	Rows       []ServiceRow `json:"rows"`
}

type envelope struct {
	Binding Binding `json:"binding"`
	Receipt receipt `json:"receipt"`
}

// Pairing is implemented by the privileged upgrade controller. Current
// checks revocation and peer identity. Readback checks the GRAI journal,
// target revisions, policy restrictions and audience on the paired channel.
// Neither function accepts data or a key supplied by the renderer.
type Pairing interface {
	Current(context.Context, Binding, Transfer) (ed25519.PublicKey, error)
	Readback(context.Context, Transfer, ServiceRow) error
}

var (
	errTrust    = errors.New("TRUST_FAILED")
	errConflict = errors.New("OPERATION_CONFLICT")
	errStale    = errors.New("PLAN_STALE")
	opaque      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
	safeName    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	revision    = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`)
)

func ids(values ...string) bool {
	for _, s := range values {
		if !opaque.MatchString(s) {
			return false
		}
	}
	return true
}

func oneOf(s string, choices ...string) bool { return slices.Contains(choices, s) }

func (r ServiceRow) valid() bool {
	if r.SourceKind != "connection" || !ids(r.SourceID, r.Type, r.Controls.PolicyRef) || !revision.MatchString(r.SourceVersion) || !safeName.MatchString(r.SafeName) {
		return false
	}
	if r.Environment != nil && !oneOf(*r.Environment, "dev", "stage", "prod") {
		return false
	}
	if !oneOf(r.Probe, "untested", "verified", "failed") ||
		!oneOf(r.Credentials.Class, "none", "local", "reference", "dynamic", "delegated", "mixed", "unknown") ||
		r.Credentials.Count < 0 || r.Credentials.Count > 9007199254740991 ||
		(r.Credentials.Count == 0) != oneOf(r.Credentials.Class, "none", "unknown") {
		return false
	}
	if !oneOf(r.Reason, "none", "source_disabled", "no_route", "missing_field", "sign_in_required", "unsupported_type", "missing_adapter", "unsupported_policy", "unverified_source", "unresolved_dependency", "conflict", "revoked", "user_excluded") ||
		!oneOf(r.Remediation, "none", "review_access", "complete_setup", "reconnect", "install_capability", "verify_source", "resolve_dependency", "resolve_conflict", "include_on_retry") {
		return false
	}
	if r.Disposition == "already_mapped" {
		if !oneOf(r.Prior, "active", "disabled", "needs_action") {
			return false
		}
	} else if r.Prior != "" {
		return false
	}
	if r.Disposition == "explicitly_excluded" {
		if r.Reason != "user_excluded" || r.Remediation != "include_on_retry" {
			return false
		}
	} else if r.Reason == "user_excluded" {
		return false
	}
	if oneOf(r.Disposition, "blocked", "explicitly_excluded") {
		if r.Target != nil || r.Probe != "untested" {
			return false
		}
	} else if r.Target == nil || !ids(r.Target.ID) || !revision.MatchString(r.Target.Version) {
		return false
	}
	if r.Disposition == "active" || r.Prior == "active" {
		return r.Environment != nil && r.Credentials.Class != "unknown" && r.Reason == "none" && r.Remediation == "none" &&
			oneOf(r.Controls.Read, "deny", "review", "allow") && oneOf(r.Controls.Write, "deny", "review", "allow")
	}
	return r.Controls.Read == "deny" && r.Controls.Write == "deny" && r.Reason != "none" && r.Remediation != "none"
}

// Recompute each count from the independent reviewed inventory. Revisions
// stay strings, even when they exceed the renderer's safe integer range.
func (r receipt) reconcile(inventory []ServiceRow) (bool, error) {
	if r.Version != 1 || r.Endpoint != "default" || r.EndpointID != "ep_default" || len(inventory) == 0 || len(r.Rows) != len(inventory) {
		return false, errTrust
	}
	counts := Totals{Inventory: len(inventory)}
	seen := make(map[string]bool)
	targets := make(map[string]bool)
	complete := true
	for i, row := range r.Rows {
		if !row.valid() || seen[row.SourceID] || !reflect.DeepEqual(row, inventory[i]) {
			return false, errTrust
		}
		seen[row.SourceID] = true
		if row.Target != nil {
			for _, name := range []string{row.Target.ID, row.SafeName} {
				key := strings.ToLower(name)
				if targets[key] {
					return false, errTrust
				}
				targets[key] = true
			}
		}
		switch row.Disposition {
		case "active":
			counts.Active++
		case "disabled":
			counts.Disabled++
		case "needs_action":
			counts.NeedsAction++
		case "already_mapped":
			counts.AlreadyMapped++
		case "blocked":
			counts.Blocked++
		case "explicitly_excluded":
			counts.Excluded++
		default:
			return false, errTrust
		}
		if row.Renamed {
			counts.Renamed++
		}
		if row.Disposition == "blocked" || row.Probe == "failed" {
			counts.Errors++
		}
		if row.Prior == "needs_action" {
			complete = false
		}
	}
	if counts != r.Counts {
		return false, errTrust
	}
	return complete && counts.Errors == 0 && counts.Excluded == 0 && counts.NeedsAction == 0, nil
}

// Journal persists the operation before any request for publication. A
// transport failure leaves the same operation pending for status lookup.
// The encrypted private entry contains no credentials or legacy paths.
type Journal struct {
	Binding       Binding
	Transfer      Transfer
	Inventory     []ServiceRow
	ReceiptDigest string
	Counts        Totals
	Complete      bool
}

func journalKey(migrationID string) string { return "migration/service/" + migrationID }

func BeginService(db *store.Store, b Binding, t Transfer, inventory []ServiceRow) error {
	if !ids(t.MigrationID, t.SourceNamespace, t.PlanRef, t.MappingRevision, t.TargetInstanceRef, b.Issuer, b.Recipient, b.Device, b.Principal, b.Challenge) ||
		b.Purpose != "grai-service-receipt-v1" || len(b.Challenge) < 32 || !b.Expires.After(time.Now()) || len(inventory) == 0 || len(inventory) > 10000 {
		return errTrust
	}
	seen := make(map[string]bool)
	for _, row := range inventory {
		if seen[row.SourceID] || !row.valid() {
			return errTrust
		}
		seen[row.SourceID] = true
	}
	current := Journal{Binding: b, Transfer: t, Inventory: inventory}
	var existing Journal
	key := journalKey(t.MigrationID)
	rev, err := db.Get(key, &existing)
	if err != nil {
		return errTrust
	}
	if rev != 0 {
		if existing.Binding == b && existing.Transfer == t && reflect.DeepEqual(existing.Inventory, inventory) {
			return nil
		}
		return errConflict
	}
	return db.Put(key, 0, current)
}

// ReconcileService never changes the service registry. It only records a
// signed terminal outcome under an already reviewed local operation.
func ReconcileService(ctx context.Context, db *store.Store, peers Pairing, migrationID string, payload, signature []byte) (Totals, bool, error) {
	fail := func(err error) (Totals, bool, error) { return Totals{}, false, err }
	if peers == nil || !ids(migrationID) || len(payload) == 0 || len(payload) > 8<<20 || len(signature) != ed25519.SignatureSize {
		return fail(errTrust)
	}
	key := journalKey(migrationID)
	var op Journal
	rev, err := db.Get(key, &op)
	if err != nil || rev == 0 || op.Transfer.MigrationID != migrationID {
		return fail(errTrust)
	}
	if !op.Binding.Expires.After(time.Now()) {
		return fail(errStale)
	}
	issuer, err := peers.Current(ctx, op.Binding, op.Transfer)
	if err != nil || len(issuer) != ed25519.PublicKeySize || !ed25519.Verify(issuer, payload, signature) {
		return fail(errTrust)
	}
	var message envelope
	if json.Unmarshal(payload, &message, json.RejectUnknownMembers(true)) != nil || message.Binding != op.Binding || message.Receipt.Transfer != op.Transfer {
		return fail(errTrust)
	}
	// Round-trip required fields to distinguish false/zero from missing or null.
	original := jsontext.Value(bytes.Clone(payload))
	encoded, err := json.Marshal(message)
	normalized := jsontext.Value(encoded)
	if err != nil || original.Canonicalize() != nil || normalized.Canonicalize() != nil || !bytes.Equal(original, normalized) {
		return fail(errTrust)
	}
	digest := sha256.Sum256(payload)
	hash := hex.EncodeToString(digest[:])
	if op.ReceiptDigest != "" && op.ReceiptDigest != hash {
		return fail(errConflict)
	}
	complete, err := message.Receipt.reconcile(op.Inventory)
	if err != nil {
		return fail(err)
	}
	for _, row := range message.Receipt.Rows {
		if ctx.Err() != nil || peers.Readback(ctx, op.Transfer, row) != nil {
			return fail(errStale)
		}
	}
	fresh, err := peers.Current(ctx, op.Binding, op.Transfer)
	if err != nil || ctx.Err() != nil || !bytes.Equal(issuer, fresh) || !op.Binding.Expires.After(time.Now()) {
		return fail(errTrust)
	}
	if op.ReceiptDigest == "" {
		op.ReceiptDigest = hash
		op.Counts = message.Receipt.Counts
		op.Complete = complete
		if db.Put(key, rev, op) != nil {
			return fail(errConflict)
		}
	}
	return op.Counts, op.Complete, nil
}
