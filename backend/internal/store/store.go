// Package store owns the single encrypted workspace writer. The storage key is
// supplied by the desktop through the inherited bootstrap pipe, never SQLite.
package store

import (
	"crypto/aes"
	"crypto/cipher"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
)

//go:embed schema.sql
var schema string

var Conflict = errors.New("CONFLICT")

type Store struct {
	db      *sql.DB
	seal    cipher.AEAD
	profile string
}

func Open(root, profile string, key []byte) (*Store, error) {
	if len(key) != 32 || profile == "" || !filepath.IsAbs(root) {
		return nil, errors.New("INVALID_INPUT")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(root, "workspace.db")
	real, err := filepath.EvalSymlinks(root)
	if err != nil || real != root {
		return nil, errors.New("DENIED")
	}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if fi, e := os.Lstat(path + suffix); e == nil && !fi.Mode().IsRegular() || e != nil && !os.IsNotExist(e) {
			return nil, errors.New("DENIED")
		}
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	seal, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db, seal, profile}
	ok := false
	defer func() {
		if !ok {
			db.Close()
		}
	}()
	if _, err = db.Exec("PRAGMA busy_timeout=500; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL"); err != nil {
		return nil, err
	}
	var version int
	if err = db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version > 1 {
		return nil, errors.New("INCOMPATIBLE")
	}
	if version == 0 {
		if _, err = db.Exec("BEGIN IMMEDIATE;" + schema + "COMMIT;"); err != nil {
			return nil, err
		}
	}
	var marker string
	v, err := s.Get("owner", &marker)
	if err != nil {
		return nil, err
	}
	if v == 0 {
		var n int
		if db.QueryRow("SELECT COUNT(*) FROM records").Scan(&n) != nil || n > 0 {
			return nil, errors.New("INTEGRITY")
		}
		if err = s.Put("owner", 0, profile); err != nil {
			return nil, err
		}
	} else if marker != profile {
		return nil, errors.New("INTEGRITY")
	}
	if _, err = db.Exec("UPDATE operation SET outcome='unknown' WHERE outcome='pending'"); err != nil {
		return nil, err
	}
	ok = true
	return s, nil
}
func (s *Store) Close() error { return s.db.Close() }
func (s *Store) aad(name string, rev int64) []byte {
	return fmt.Appendf(nil, "v1/%s/%s/%d", s.profile, name, rev)
}
func (s *Store) Get(name string, dst any) (int64, error) {
	var rev int64
	var blob []byte
	err := s.db.QueryRow("SELECT revision,sealed FROM records WHERE name=?", name).Scan(&rev, &blob)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	data, err := s.seal.Open(nil, nil, blob, s.aad(name, rev))
	if err != nil || json.Unmarshal(data, dst) != nil {
		return 0, errors.New("INTEGRITY")
	}
	return rev, nil
}
func (s *Store) Put(name string, expected int64, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	blob := s.seal.Seal(nil, nil, data, s.aad(name, expected+1))
	var res sql.Result
	if expected == 0 {
		res, err = s.db.Exec("INSERT OR IGNORE INTO records VALUES(?,1,?)", name, blob)
	} else {
		res, err = s.db.Exec("UPDATE records SET revision=revision+1,sealed=? WHERE name=? AND revision=?", blob, name, expected)
	}
	if err != nil {
		return err
	}
	if n, e := res.RowsAffected(); e != nil || n != 1 {
		return Conflict
	}
	return nil
}

// Reserve before dispatch. On a broken pipe the next session must not replay a write.
func (s *Store) Reserve(id, method string) error {
	r, err := s.db.Exec("INSERT OR IGNORE INTO operation(id,method) VALUES(?,?)", id, method)
	if err != nil {
		return err
	}
	if n, e := r.RowsAffected(); e != nil || n != 1 {
		return Conflict
	}
	return nil
}
func (s *Store) Finish(id, outcome string) error {
	_, err := s.db.Exec("UPDATE operation SET outcome=? WHERE id=?", outcome, id)
	return err
}

// Drop deletes a record for good.
func (s *Store) Drop(name string) error {
	_, err := s.db.Exec("DELETE FROM records WHERE name=?", name)
	return err
}

// Names lists the records whose names begin like this. The index of the names tells them, so it
// opens no record, however large they are.
func (s *Store) Names(prefix string) ([]string, error) {
	rows, err := s.db.Query("SELECT name FROM records WHERE name>=? AND name<? ORDER BY name", prefix, prefix+"\U0010FFFF")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}
