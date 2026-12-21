package migration

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"github.com/tink-crypto/tink-go/v2/tink"
)

// LegacySnapshot exists only inside the one-time reader. The caller checks the
// recipient and selected scope before unlocking, uses distinct signed channels,
// and calls Check immediately before releasing or committing each batch.
// A snapshot is never a wire format or a desktop response.
type LegacySnapshot struct {
	Namespace string
	Schema    int
	Services  []LegacyService
	Trackers  []LegacyTracker
	Accounts  []LegacyAccount
	Scopes    []LegacyScope
	Workflows []LegacyWorkflow
	Runs      []LegacyRun
	Check     func() error
}

func (*LegacySnapshot) MarshalJSON() ([]byte, error) { return nil, errors.New("CHANNEL_REQUIRED") }

// Enabled records only the source switch. No legacy client, endpoint, tool,
// template or bypass grant is transferable. The destination must stage OFF.
type LegacyService struct {
	Policy                      *upgrade.PolicyProof
	ID, Name, Type, Env, Reason string
	Version                     int64
	Enabled                     bool
	Config, Metadata, MCP       json.RawMessage
	Secrets                     map[string][]byte
	SecretVersions              map[string]int64
}

type LegacyTracker struct {
	ID, Name, Kind, BaseURL, Deployment, Login, AccountID, Reason string
	Settings                                                      json.RawMessage
	Version, TokenVersion                                         int64
	Token                                                         []byte
}

type LegacyAccount struct {
	ID, Agent, Name, Reason, RecentModels, RecentEffort string
	Version, LastUsedAt                                 int64
	Usual, Default                                      bool
}

type LegacyScope struct {
	ConnectionID, ScopeKey, Folder, AdditionalFolders, BaseBranch, DefaultAgent, DefaultAccountID, Reason string
	Version                                                                                               int64
}

type LegacyWorkflow struct{ ConnectionID, IssueID, Status, Reason string }

// These are archive records only. They deliberately have no executable
// payload, active question, file reference, or provider session handle.
type LegacyRun struct {
	TranscriptIssue                                                                                   string `json:"TranscriptIssue,omitempty"`
	ID, ConnectionID, TrackerKind, IssueKey, ScopeKey, Agent, AccountID, State, OriginalState, Reason string
	Model, Effort, Branch, BaseBranch, BaseSHA, PRURL                                                 string
	Version, CreatedAt, EndedAt, LastSeq, OmittedEvents                                               int64
	Events                                                                                            []LegacyEvent
}

type LegacyEvent struct {
	ID, Kind, Text, Header, Answer, Author string
	Seq, Position, Generation              int64
	Final, Multiple, Redacted              bool
	Choices                                []string
	Steps                                  []LegacyStep
	Questions                              []LegacyQuestion
}

type LegacyStep struct{ Text, Status string }
type LegacyQuestion struct {
	Title   string
	Options []string
}

type legacyReader struct {
	ctx       context.Context
	tx        *sql.Tx
	master    tink.AEAD
	keyID     int64
	rowKey    []byte
	remaining int
	snapshot  *LegacySnapshot
}

const (
	services = 1 << iota
	trackers
	history
)

var (
	errLocked    = errors.New("LEGACY_UNLOCK_REQUIRED")
	errIntegrity = errors.New("LEGACY_INTEGRITY")
	errLimit     = errors.New("LEGACY_LIMIT")
	nativeID     = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,128}$`)
)

type legacyAuthorization func(context.Context, string) ([]byte, error)

// WithUnlockedLegacy is for an explicitly authorized combined local transfer.
// Each consumer must project its own allowlist. For separate decisions use the
// narrower entry points, which never open another recipient's credentials.
func WithUnlockedLegacy(ctx context.Context, home string, consume func(*LegacySnapshot) error) error {
	return withLegacy(ctx, home, services|trackers|history, authorizeLegacy, consume)
}

func WithUnlockedServices(ctx context.Context, home string, consume func(*LegacySnapshot) error) error {
	return withLegacy(ctx, home, services, authorizeLegacy, consume)
}

func WithUnlockedTrackers(ctx context.Context, home string, consume func(*LegacySnapshot) error) error {
	return withLegacy(ctx, home, trackers, authorizeLegacy, consume)
}

func WithUnlockedHistory(ctx context.Context, home string, consume func(*LegacySnapshot) error) error {
	return withLegacy(ctx, home, history, authorizeLegacy, consume)
}

func withLegacy(ctx context.Context, home string, channel int, authorize legacyAuthorization, consume func(*LegacySnapshot) error) error {
	if consume == nil || authorize == nil {
		return errLocked
	}
	var result error
	p := withSource(ctx, home, func(tx *sql.Tx, p Preview, check func() error) {
		s := &LegacySnapshot{Schema: p.Schema, Check: check}
		defer s.erase()
		r := &legacyReader{ctx: ctx, tx: tx, snapshot: s, remaining: 64 << 20}
		result = r.read(home, channel, authorize, consume)
	})
	if p.Code != "EXPORTER_REQUIRED" {
		return errors.New(p.Code)
	}
	return result
}

func (s *LegacySnapshot) erase() {
	for i := range s.Services {
		s.Services[i].erase()
	}
	for i := range s.Trackers {
		clear(s.Trackers[i].Token)
		clear(s.Trackers[i].Settings)
	}
	*s = LegacySnapshot{}
}

func (s *LegacyService) erase() {
	for _, secret := range s.Secrets {
		clear(secret)
	}
	clear(s.Config)
	clear(s.Metadata)
	clear(s.MCP)
}

func (r *legacyReader) read(home string, channel int, authorize legacyAuthorization, consume func(*LegacySnapshot) error) error {
	root, err := os.OpenRoot(home)
	if err != nil {
		return errIntegrity
	}
	defer root.Close()
	master, checkMaster, err := readPrivate(root, "master.keyset", 1<<20, false)
	if err != nil {
		return err
	}
	defer clear(master)
	one, checkReference, err := readPrivate(root, "master.keyset.osk", 4096, true)
	if err != nil {
		return err
	}
	defer clear(one)
	s := r.snapshot
	check := s.Check
	s.Check = func() error {
		if err := check(); err != nil {
			return err
		}
		if !checkMaster() || !checkReference() {
			return errIntegrity
		}
		return nil
	}
	var ref struct {
		Format  string `json:"format"`
		Account string `json:"account"`
	}
	if len(one) > 0 && (jsonv2.Unmarshal(one, &ref, jsonv2.RejectUnknownMembers(true)) != nil || ref.Format != "gaterook-native-key-v1" || !nativeID.MatchString(ref.Account)) {
		return errLocked
	}
	if err := s.Check(); err != nil {
		return err
	}
	key, err := authorize(r.ctx, ref.Account)
	defer clear(key)
	if err != nil || (ref.Account != "" && len(key) != 32) || (ref.Account == "" && len(key) != 0) {
		return errLocked
	}
	if err := s.Check(); err != nil {
		return err
	}
	if err := r.unlock(master, key); err != nil {
		return err
	}
	clear(master)
	clear(key)
	defer clear(r.rowKey)
	if channel&services != 0 {
		if err := r.readServices(); err != nil {
			return err
		}
	}
	if s.Schema >= 120 {
		if channel&(trackers|history) != 0 {
			if err := r.readTrackers(channel&trackers != 0); err != nil {
				return err
			}
			if err := r.readAccounts(); err != nil {
				return err
			}
			if err := r.readScopes(); err != nil {
				return err
			}
		}
		if channel&trackers == 0 {
			s.Trackers = nil
		}
		if channel&history != 0 {
			if err := r.readHistory(); err != nil {
				return err
			}
		}
	}
	if err := s.Check(); err != nil {
		return err
	}
	return consume(s)
}

// No key replacement, key recovery, normal startup or provider fallback.
// Revalidate the same owner and file identity throughout the exchange.
func readPrivate(root *os.Root, name string, limit int64, optional bool) ([]byte, func() bool, error) {
	path := filepath.Join(root.Name(), name)
	before, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) && optional {
		return nil, func() bool { _, err := root.Lstat(name); return errors.Is(err, os.ErrNotExist) }, nil
	}
	if err != nil || !before.Mode().IsRegular() || !private(path, before) || before.Size() <= 0 || before.Size() > limit {
		return nil, nil, errLocked
	}
	check := func() bool {
		f, e := root.Lstat(name)
		return e == nil && os.SameFile(before, f) && before.Size() == f.Size() && before.ModTime().Equal(f.ModTime()) && private(path, f)
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, nil, errLocked
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(before, opened) {
		return nil, nil, errIntegrity
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) != before.Size() || !check() {
		clear(data)
		return nil, nil, errIntegrity
	}
	return data, check, nil
}

func (r *legacyReader) purposeKeys(root []byte) error {
	defer clear(root)
	if len(root) != 32 {
		return errIntegrity
	}
	rowKey, err := hkdf.Key(sha256.New, root, nil, "row-mac/v1", 32)
	if err != nil {
		return errIntegrity
	}
	r.rowKey = rowKey
	id, err := hkdf.Key(sha256.New, root, nil, "gaterook/migration/source/v1", 32)
	if err != nil {
		clear(rowKey)
		return errIntegrity
	}
	r.snapshot.Namespace = hex.EncodeToString(id)
	clear(id)
	return nil
}
