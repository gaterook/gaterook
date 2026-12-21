// Package migration performs read-only upgrade checks and reconciles signed
// service receipts. A successful inventory confers no authority over any row.
package migration

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	contracts "github.com/gaterook/gaterook/backend/contracts/migration"
	_ "modernc.org/sqlite"
)

// Preview intentionally has no user-controlled strings, IDs, paths or settings.
// All counts are informational and valid only for EXPORTER_REQUIRED.
type Preview struct {
	Present       bool   `json:"present"`
	Code          string `json:"code"`
	Schema        int    `json:"schema"`
	Services      int    `json:"services"`
	Disabled      int    `json:"disabled"`
	Unattached    int    `json:"unattached"`
	Multiple      int    `json:"multiple"`
	UnknownTypes  int    `json:"unknownTypes"`
	EndpointTools int    `json:"endpointTools"`
	Trackers      int    `json:"trackers"`
	Accounts      int    `json:"accounts"`
	Runs          int    `json:"runs"`
}

var (
	baseline   = contracts.Baseline()
	candidates = contracts.Candidates()
	inspection sync.Mutex
)

func pending(code string) Preview { return Preview{Present: true, Code: code} }

// Detect examines only the selected installation. Callers must exclude demo
// launches and supply the home from trusted startup state, never renderer input.
func Detect(home string) Preview {
	if home == "" {
		return Preview{Code: "NONE"}
	}
	if !filepath.IsAbs(home) || strings.EqualFold(filepath.Base(filepath.Clean(home)), ".mcp-gateway") {
		return pending("TRUST_FAILED")
	}
	h, err := os.Lstat(home)
	if errors.Is(err, os.ErrNotExist) {
		return Preview{Code: "NONE"}
	}
	if err != nil || !h.IsDir() {
		return pending("TRUST_FAILED")
	}
	path := filepath.Join(home, "gateway.db")
	f, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return Preview{Code: "NONE"}
	}
	if err != nil || !f.Mode().IsRegular() || !private(home, h) || !private(path, f) {
		return pending("TRUST_FAILED")
	}
	return pending("PENDING")
}

// Inspect only counts records. The original row MACs, secret ownership and
// consent must be established separately by a trusted transition reader.
func Inspect(ctx context.Context, home string) Preview {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return withSource(ctx, home, nil)
}

// The same read transaction and the same Java-compatible lock cover eligibility,
// source authentication, transfer and acknowledgement. Only a count preview
// may finish without authenticating the master and original rows.
type sourceVisit func(*sql.Tx, Preview, func() error)

func withSource(ctx context.Context, home string, visit sourceVisit) Preview {
	if p := Detect(home); p.Code != "PENDING" {
		return p
	}
	// POSIX file locks belong to the process. A second local descriptor
	// closing while the first inspection is running would release its lock.
	if !inspection.TryLock() {
		return pending("SOURCE_BUSY")
	}
	defer inspection.Unlock()
	denied := pending("TRUST_FAILED")
	homeInfo, err := os.Lstat(home)
	if err != nil || !homeInfo.IsDir() || !private(home, homeInfo) {
		return denied
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		return denied
	}
	defer root.Close()
	info, err := root.Lstat("core.lock")
	if err != nil || !info.Mode().IsRegular() || !private(filepath.Join(home, "core.lock"), info) {
		return denied
	}
	// No create or truncate. Closing this descriptor releases the writer lock.
	lock, err := root.OpenFile("core.lock", os.O_WRONLY, 0)
	if err != nil {
		return denied
	}
	defer lock.Close()
	opened, err := lock.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return denied
	}
	if !tryLock(lock) {
		return pending("SOURCE_BUSY")
	}
	if _, err := root.Lstat(".reset-pending"); !errors.Is(err, os.ErrNotExist) {
		return pending("SOURCE_BUSY")
	}
	files := map[string]os.FileInfo{}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		name := "gateway.db" + suffix
		f, err := root.Lstat(name)
		if suffix != "" && errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !f.Mode().IsRegular() || !private(filepath.Join(home, name), f) {
			return denied
		}
		files[name] = f
	}
	if files["gateway.db-journal"] != nil {
		return pending("SOURCE_BUSY")
	}
	path := filepath.ToSlash(filepath.Join(home, "gateway.db"))
	if path[0] != '/' {
		path = "/" + path
	}
	u := url.URL{Scheme: "file", Path: path}
	q := u.Query()
	q.Set("mode", "ro")
	if wal := files["gateway.db-wal"]; wal == nil || wal.Size() == 0 {
		// Never create WAL sidecars in a clean, quiescent installation.
		q.Set("immutable", "1")
	} else if files["gateway.db-shm"] == nil {
		// Never ignore a committed WAL or rebuild a missing index on disk.
		return pending("SOURCE_BUSY")
	}
	for _, pragma := range []string{"query_only(1)", "cell_size_check(1)", "trusted_schema(0)", "temp_store(MEMORY)", "busy_timeout(500)"} {
		q.Add("_pragma", pragma)
	}
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return denied
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return pending("SOURCE_BUSY")
	}
	defer tx.Rollback()
	version := qualify(ctx, tx)
	if ctx.Err() != nil {
		return pending("SOURCE_BUSY")
	}
	if version == 0 {
		return pending("UNSUPPORTED_SCHEMA")
	}
	var rotating int
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM master_key_state WHERE rotation_target_key_id IS NOT NULL").Scan(&rotating); err != nil {
		return denied
	}
	if rotating != 0 {
		return pending("SOURCE_BUSY")
	}
	p := pending("EXPORTER_REQUIRED")
	p.Schema = version
	if !inventory(ctx, tx, &p) {
		return denied
	}
	check := func() error {
		if ctx.Err() != nil {
			return errors.New("SOURCE_BUSY")
		}
		if f, e := os.Lstat(home); e != nil || !os.SameFile(homeInfo, f) || !private(home, f) {
			return errors.New("TRUST_FAILED")
		}
		for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
			name := "gateway.db" + suffix
			original := files[name]
			if original == nil {
				if _, e := root.Lstat(name); !errors.Is(e, os.ErrNotExist) {
					return errors.New("SOURCE_BUSY")
				}
				continue
			}
			f, err := os.Lstat(filepath.Join(home, name))
			if err != nil || !os.SameFile(original, f) || !private(filepath.Join(home, name), f) || f.Size() != original.Size() || (name != "gateway.db-shm" && !original.ModTime().Equal(f.ModTime())) {
				return errors.New("TRUST_FAILED")
			}
		}
		if f, err := os.Lstat(filepath.Join(home, "core.lock")); err != nil || !os.SameFile(opened, f) || !private(filepath.Join(home, "core.lock"), f) {
			return errors.New("TRUST_FAILED")
		}
		if _, err := root.Lstat(".reset-pending"); !errors.Is(err, os.ErrNotExist) {
			return errors.New("SOURCE_BUSY")
		}
		return nil
	}
	if err := check(); err != nil {
		return pending(err.Error())
	}
	if visit != nil {
		visit(tx, p, check)
		if err := check(); err != nil {
			return pending(err.Error())
		}
	}
	return p
}

func qualify(ctx context.Context, tx *sql.Tx) int {
	// Refuse views, triggers, modified tables and extra schema objects before
	// reading any application records. The history table itself must be real.
	digest := fingerprint(ctx, tx)
	known := false
	for _, expected := range baseline.Schemas {
		if expected == digest {
			known = true
			break
		}
	}
	if !known {
		return 0
	}
	rows, err := tx.QueryContext(ctx, `SELECT installed_rank,version,description,type,script,checksum,success=1 FROM flyway_schema_history ORDER BY installed_rank`)
	if err != nil {
		return 0
	}
	defer rows.Close()
	var n int
	var version string
	for rows.Next() {
		var rank, success int
		var description, kind, name string
		var sum int32
		if n >= len(baseline.Scripts) || rows.Scan(&rank, &version, &description, &kind, &name, &sum, &success) != nil {
			return 0
		}
		want := baseline.Scripts[n]
		_, title, _ := strings.Cut(strings.TrimSuffix(want.Script, ".sql"), "__")
		if rank != n+1 || version != want.Version || name != want.Script || description != strings.ReplaceAll(title, "_", " ") || kind != "SQL" || sum != want.Checksum || success != 1 {
			return 0
		}
		n++
	}
	expected, ok := baseline.Schemas[version]
	if !ok || rows.Err() != nil || digest != expected {
		return 0
	}
	var result string
	if err := tx.QueryRowContext(ctx, "PRAGMA integrity_check(1)").Scan(&result); err != nil || result != "ok" {
		return 0
	}
	number, _ := strconv.Atoi(version)
	return number
}

func fingerprint(ctx context.Context, tx *sql.Tx) string {
	rows, err := tx.QueryContext(ctx, `SELECT type,name,tbl_name,sql FROM sqlite_schema
	WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
	ORDER BY type,name`)
	if err != nil {
		return ""
	}
	defer rows.Close()
	h := sha256.New()
	for rows.Next() {
		var parts [4]string
		if rows.Scan(&parts[0], &parts[1], &parts[2], &parts[3]) != nil {
			return ""
		}
		for _, part := range parts {
			h.Write([]byte(part))
			h.Write([]byte{0})
		}
	}
	if rows.Err() != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func inventory(ctx context.Context, tx *sql.Tx, p *Preview) bool {
	rows, err := tx.QueryContext(ctx, `SELECT CASE WHEN length(CAST(c.type AS BLOB)) BETWEEN 1 AND 48 THEN c.type ELSE '' END,
	c.enabled=1, count(ec.id) FROM connection c LEFT JOIN endpoint_connection ec ON ec.connection_id=c.id GROUP BY c.id`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var kind string
		var enabled bool
		var memberships int
		if rows.Scan(&kind, &enabled, &memberships) != nil {
			return false
		}
		p.Services++
		if !enabled {
			p.Disabled++
		}
		if memberships == 0 {
			p.Unattached++
		}
		if memberships > 1 {
			p.Multiple++
		}
		if _, ok := candidates[kind]; !ok {
			p.UnknownTypes++
		}
	}
	if rows.Err() != nil {
		return false
	}
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM endpoint_tool WHERE connection_id IS NULL").Scan(&p.EndpointTools); err != nil {
		return false
	}
	if p.Schema >= 111 {
		err = tx.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM tracker_connection),
			(SELECT count(*) FROM agent_account), (SELECT count(*) FROM development_run)`).Scan(&p.Trackers, &p.Accounts, &p.Runs)
	}
	return err == nil
}
