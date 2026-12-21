package trackers

import (
	"crypto/sha256"
	"encoding/json"
	"sync"
	"time"
)

// A renderer gets a random handle, never a provider token or a request path.
// Only keep positions in memory. Every use still verifies the account and
// checks the project or repository against the current grant.
type issuePosition struct {
	scope, page int
	token       string
	first       string // first undelivered issue if the response split a provider page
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

func (at issuePosition) save(grant [32]byte) string {
	cursor := issueCursor{nonce(), grant, time.Now().Add(15 * time.Minute), at}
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
