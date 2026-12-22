package trackers

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"maps"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// A read relies on a check of the same credential for this long.
	checkLife = 10 * time.Minute
	// The custom field of a site that holds the sprints hardly ever changes.
	columnLife = 24 * time.Hour
)

// memory is what this process knows about the connected accounts. Jira counts
// every answer against a quota that all people who sign in to GateRook share,
// so nothing is asked again without a reason. It holds no credential and no
// ticket, and it is never stored. A nil memory knows nothing.
type memory struct {
	sync.Mutex
	paused  map[string]time.Time
	checked map[string]time.Time
	columns map[string]column
}

type column struct {
	name string
	read time.Time
}

var shared memory

// live returns a client for the real providers.
func live(ctx context.Context) *client {
	return &client{ctx: ctx, transport: direct, memory: &shared}
}

// recent compares wall clocks. The other one stops while the computer sleeps.
func recent(at time.Time, life time.Duration) bool {
	age := time.Since(at.Round(0))
	return !at.IsZero() && age >= 0 && age < life
}

// owner names the account whose requests a provider counts together. It is
// empty until the account is verified.
func (b Binding) owner() string {
	if b.Principal == "" {
		return ""
	}
	return strings.Join([]string{b.Provider, b.Method, b.Host, b.CloudID, b.Principal}, "\n")
}

// fingerprint changes with every part of a stored grant, also with its token.
func (b Binding) fingerprint() string {
	data, err := json.Marshal(b)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return string(sum[:])
}

// pausedUntil returns when the provider accepts requests of an account again.
// It is zero when nothing is known to hold them up.
func (m *memory) pausedUntil(b Binding) time.Time {
	if m == nil {
		return time.Time{}
	}
	m.Lock()
	defer m.Unlock()
	if until := m.paused[b.owner()]; time.Now().Before(until) {
		return until
	}
	return time.Time{}
}

func (m *memory) pause(b Binding, wait time.Duration) {
	if m == nil || b.owner() == "" {
		return
	}
	m.Lock()
	defer m.Unlock()
	if m.paused == nil {
		m.paused = map[string]time.Time{}
	}
	m.paused[b.owner()] = time.Now().Add(wait).Round(0)
}

// trusts reports whether this grant, or one of its scopes, was verified a moment ago.
func (m *memory) trusts(grant, scope string) bool {
	if m == nil || grant == "" {
		return false
	}
	m.Lock()
	defer m.Unlock()
	return recent(m.checked[grant+scope], checkLife)
}

func (m *memory) trust(grant, scope string) {
	if m == nil || grant == "" {
		return
	}
	m.Lock()
	defer m.Unlock()
	if m.checked == nil {
		m.checked = map[string]time.Time{}
	}
	maps.DeleteFunc(m.checked, func(_ string, at time.Time) bool { return !recent(at, checkLife) })
	m.checked[grant+scope] = time.Now()
}

// distrust makes the next read verify the account again.
func (m *memory) distrust(grant string) {
	if m == nil || grant == "" {
		return
	}
	m.Lock()
	defer m.Unlock()
	maps.DeleteFunc(m.checked, func(key string, _ time.Time) bool { return strings.HasPrefix(key, grant) })
}

func (m *memory) column(b Binding) (string, bool) {
	if m == nil {
		return "", false
	}
	m.Lock()
	defer m.Unlock()
	c := m.columns[b.owner()]
	return c.name, recent(c.read, columnLife)
}

func (m *memory) setColumn(b Binding, name string) {
	if m == nil || b.owner() == "" {
		return
	}
	m.Lock()
	defer m.Unlock()
	if m.columns == nil {
		m.columns = map[string]column{}
	}
	m.columns[b.owner()] = column{name, time.Now()}
}

// refusal reports whether an answer refuses a request only because there were
// too many, and how long that lasts. GitHub also answers with 403 then.
func refusal(provider string, res *http.Response) (time.Duration, bool) {
	after, reset := res.Header.Get("Retry-After"), res.Header.Get("X-RateLimit-Reset")
	if res.StatusCode != http.StatusTooManyRequests && (res.StatusCode != http.StatusForbidden || provider != "github" ||
		after == "" && res.Header.Get("X-RateLimit-Remaining") != "0") {
		return 0, false
	}
	wait := time.Minute
	if seconds, err := strconv.Atoi(after); err == nil {
		wait = time.Duration(min(seconds, 3600)) * time.Second
	} else if seconds, err := strconv.ParseInt(reset, 10, 64); err == nil {
		wait = time.Until(time.Unix(seconds, 0))
	} else if at, err := time.Parse(time.RFC3339, reset); err == nil {
		wait = time.Until(at)
	}
	// Both providers count by the hour. A wrong header must not hold an account up for longer.
	return min(max(wait, time.Second), time.Hour), true
}
