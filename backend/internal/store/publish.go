package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
)

type Change struct {
	Name     string
	Expected int64
	Value    any
}

// Publish verifies encrypted read-back for each row and obtains fresh final
// approval inside the single writer transaction, just before publication.
func (s *Store) Publish(ctx context.Context, changes []Change, approve func() error) error {
	if len(changes) == 0 || approve == nil {
		return Conflict
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	seen := map[string]bool{}
	for _, change := range changes {
		if change.Name == "" || seen[change.Name] || change.Expected < 0 {
			return Conflict
		}
		seen[change.Name] = true
		if err := s.writeChecked(ctx, tx, change); err != nil {
			return err
		}
	}
	if err = approve(); err != nil {
		return err
	}
	return tx.Commit()
}
func (s *Store) writeChecked(ctx context.Context, tx *sql.Tx, c Change) error {
	data, err := json.Marshal(c.Value)
	defer clear(data)
	if err != nil {
		return Conflict
	}
	rev := c.Expected + 1
	aad := s.aad(c.Name, rev)
	sealed := s.seal.Seal(nil, nil, data, aad)
	var result sql.Result
	if rev == 1 {
		result, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO records VALUES(?,1,?)", c.Name, sealed)
	} else {
		result, err = tx.ExecContext(ctx, "UPDATE records SET revision=?,sealed=? WHERE name=? AND revision=?", rev, sealed, c.Name, c.Expected)
	}
	if err != nil {
		return Conflict
	}
	if n, e := result.RowsAffected(); e != nil || n != 1 {
		return Conflict
	}
	var check []byte
	if tx.QueryRowContext(ctx, "SELECT sealed FROM records WHERE name=? AND revision=?", c.Name, rev).Scan(&check) != nil {
		return Conflict
	}
	plain, err := s.seal.Open(nil, nil, check, aad)
	defer clear(plain)
	if err != nil || !bytes.Equal(data, plain) {
		return Conflict
	}
	return nil
}
