package trackers

import (
	"crypto/sha256"
	"encoding/json"
	"sync"
	"time"
)

// A renderer gets a random handle, never a provider token or a request path.
// Only keep positions in memory. Every use still checks the account and the
// project or repository against the current grant.
type issuePosition struct {
	scope, page int
	token       string
	first       string    // first undelivered issue if the response split a provider page
	since       time.Time // only what GitHub updated after it, never part of a handle
}

type issueCursor struct {
	handle  string
	grant   [32]byte
	expires time.Time
	at      issuePosition
}

var cursors struct {
	sync.Mutex
	next    int
	entries [256]issueCursor
}

func (b Binding) issueGrant() ([32]byte, error) {
	identity, err := json.Marshal([]any{b.ID, b.Provider, b.Method, b.Host, b.CloudID, b.Principal, b.Checked, b.Scopes, b.Containers})
	if err != nil {
		return [32]byte{}, denied
	}
	return sha256.Sum256(identity), nil
}

// A list stays open for a working day. Starting it again would cost a whole
// read of everything that was loaded.
func (at issuePosition) save(grant [32]byte) string {
	cursor := issueCursor{nonce(), grant, time.Now().Add(24 * time.Hour), at}
	cursors.Lock()
	defer cursors.Unlock()
	cursors.entries[cursors.next] = cursor
	cursors.next = (cursors.next + 1) % len(cursors.entries)
	return cursor.handle
}

func resumeIssues(handle string, grant [32]byte) (issuePosition, error) {
	if handle == "" {
		return issuePosition{page: 1}, nil
	}
	cursors.Lock()
	defer cursors.Unlock()
	for _, cursor := range cursors.entries {
		if cursor.handle == handle && cursor.grant == grant && time.Now().Before(cursor.expires) {
			return cursor.at, nil
		}
	}
	return issuePosition{}, stale
}

// keepCursors carries the positions over to the same account with a new token.
func keepCursors(from, to Binding) {
	old, err := from.issueGrant()
	grant, failed := to.issueGrant()
	if err != nil || failed != nil {
		return
	}
	cursors.Lock()
	defer cursors.Unlock()
	for i := range cursors.entries {
		if c := &cursors.entries[i]; c.handle != "" && c.grant == old {
			c.grant = grant
		}
	}
}
