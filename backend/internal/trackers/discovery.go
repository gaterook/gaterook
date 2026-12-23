package trackers

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

const (
	resourcesPath = "/oauth/token/accessible-resources"
	maxSites      = 20
	maxChoices    = 500
	maxTotal      = 1000
)

var cloudID = regexp.MustCompile("^[A-Za-z0-9-]{1,64}$")

func (b Binding) signInCredential() error {
	if b.Imported || b.Method != "signin" || b.Email != "" || !visible(b.Token, 16384) {
		return denied
	}
	switch b.Provider {
	case "github":
		if b.Host != "github.com" || b.CloudID != "" || b.RefreshToken != "" || b.JiraWriteGranted {
			return denied
		}
	case "jira":
		if !visible(b.RefreshToken, 8192) || b.ExpiresAt.IsZero() || b.RefreshToken == b.Token {
			return denied
		}
	default:
		return denied
	}
	return nil
}

func (b Binding) safeLabel(label string) bool {
	if len(label) > 512 || strings.TrimSpace(label) == "" || strings.Contains(label, "://") ||
		strings.IndexFunc(label, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) >= 0 {
		return false
	}
	for _, secret := range []string{b.Token, b.RefreshToken} {
		if label == secret || len(secret) >= 8 && strings.Contains(label, secret) {
			return false
		}
	}
	return true
}

type jiraSite struct {
	host, id string
	writable bool
}

// Accept only exact Jira Cloud origins, and never use a returned URL as a
// request destination. All Jira OAuth traffic goes to api.atlassian.com.
func (c *client) sites() ([]jiraSite, error) {
	var rows []struct {
		ID, URL string
		Scopes  []string
	}
	if err := c.call("GET", resourcesPath, nil, &rows); err != nil {
		return nil, err
	}
	ids := map[string]bool{}
	hosts := map[string]bool{}
	var sites []jiraSite
	for _, r := range rows {
		host, ok := strings.CutPrefix(strings.TrimSuffix(r.URL, "/"), "https://")
		if !ok || !site.MatchString(host) || !cloudID.MatchString(r.ID) || !slices.Contains(r.Scopes, "read:jira-work") {
			continue
		}
		if ids[r.ID] || hosts[host] {
			return nil, denied
		}
		ids[r.ID], hosts[host] = true, true
		sites = append(sites, jiraSite{host, r.ID, slices.Contains(r.Scopes, "write:jira-work")})
	}
	if len(sites) == 0 {
		return nil, denied
	}
	return sites, nil
}

func (c *client) verifySite() error {
	c.jiraWrite = false
	if !cloudID.MatchString(c.CloudID) || !site.MatchString(c.Host) {
		return denied
	}
	sites, err := c.sites()
	if err != nil {
		return err
	}
	for _, s := range sites {
		if c.Host == s.host && c.CloudID == s.id {
			c.JiraWriteGranted = c.JiraWriteGranted && s.writable
			c.jiraWrite = c.JiraWriteGranted
			return nil
		}
	}
	return denied
}

func discover(ctx context.Context, transport http.RoundTripper, b Binding) ([]Binding, error) {
	sites := []jiraSite{{host: "github.com"}}
	if b.Provider == "jira" {
		var err error
		sites, err = (&client{ctx: ctx, transport: transport, Binding: b}).sites()
		if err != nil {
			return nil, err
		}
	}
	choices := make([]Binding, 0, min(maxSites, len(sites)))
	remaining := maxTotal
	for i, s := range sites {
		if i == maxSites || remaining == 0 {
			for i := range choices {
				choices[i].Truncated = true
			}
			break
		}
		c := client{ctx: ctx, transport: transport, Binding: b}
		c.JiraWriteGranted = s.writable
		c.Host, c.CloudID, c.ID = s.host, s.id, rand.Text()
		if err := c.verifyAccount(); err != nil {
			return nil, err
		}
		if len(choices) != 0 && choices[0].Principal != c.Principal {
			return nil, denied
		}
		if err := c.discoverScopes(min(maxChoices, remaining)); err != nil {
			return nil, err
		}
		if len(c.Scopes) == 0 {
			continue
		}
		remaining -= len(c.Scopes)
		choices = append(choices, c.Binding)
	}
	if len(choices) == 0 {
		return nil, denied
	}
	return choices, nil
}

type discoverable struct {
	ID       json.Number
	FullName string `json:"full_name"`
	Key      string
	Name     string
}

// Discovery produces choices only. Named scopes and their immutable IDs
// are fetched independently at confirmation and rechecked before use.
func (c *client) discoverScopes(limit int) error {
	c.Containers = map[string]string{}
	c.ScopeNames = map[string]string{}
	seen := map[string]bool{}
	offset := 0
	for page := 1; page <= 10; page++ {
		var rows []discoverable
		var more bool
		if c.Provider == "github" {
			path := "/user/repos?sort=full_name&per_page=100&page=" + strconv.Itoa(page)
			if err := c.call("GET", path, nil, &rows); err != nil {
				return err
			}
			more = len(rows) == 100
		} else {
			path := "/rest/api/3/project/search?maxResults=100&startAt=" + strconv.Itoa(offset)
			var result struct {
				StartAt int
				Total   int
				IsLast  *bool
				Values  []discoverable
			}
			if err := c.call("GET", path, nil, &result); err != nil {
				return err
			}
			if result.StartAt != offset || result.Total < 0 {
				return stale
			}
			rows = result.Values
			more = offset+len(rows) < result.Total || result.IsLast != nil && !*result.IsLast
		}
		if len(rows) > 100 || len(rows) == 0 && more {
			return stale
		}
		for _, row := range rows {
			scope := row.Key
			if c.Provider == "github" {
				scope = strings.ToLower(row.FullName)
			}
			if !validScope(c.Provider, scope) || !number.MatchString(row.ID.String()) || !c.safeLabel(scope) {
				c.Truncated = true
				continue
			}
			if c.Containers[scope] != "" || seen[row.ID.String()] {
				return stale
			}
			if len(c.Scopes) == limit {
				c.Truncated = true
				return nil
			}
			c.Scopes = append(c.Scopes, scope)
			c.Containers[scope] = row.ID.String()
			seen[row.ID.String()] = true
			if c.Provider == "jira" && len(row.Name) <= 128 && c.safeLabel(row.Name) {
				c.ScopeNames[scope] = row.Name
			}
		}
		if !more {
			return nil
		}
		offset += len(rows)
	}
	c.Truncated = true
	return nil
}

func sameAccount(a, b Binding) bool {
	return a.Host == b.Host && a.Provider == b.Provider && a.Principal != "" && a.Principal == b.Principal &&
		(a.CloudID == "" || b.CloudID == "" || a.CloudID == b.CloudID)
}

// replaces names the connected account that b takes the place of once the person confirms it, if there is one.
// A person who renews one account names it with id, and only the same account can take its place.
func replaces(bindings []Binding, b Binding, id string) (string, error) {
	known := false
	for _, live := range bindings {
		if live.Pending || id != "" && live.ID != id {
			continue
		}
		if sameAccount(live, b) {
			return live.ID, nil
		}
		known = true
	}
	switch {
	case id == "":
		return "", nil
	case known:
		return "", otherAccount
	}
	return "", denied
}

// shares reports whether both accounts have the same project or repository. Each one belongs to a single account.
// Otherwise its tasks would be in the lists twice, and nobody could tell which account acts on them.
func (b Binding) shares(other Binding) bool {
	return b.Provider == other.Provider && b.Host == other.Host && slices.ContainsFunc(b.Scopes, func(scope string) bool {
		return slices.ContainsFunc(other.Scopes, func(s string) bool { return other.Containers[s] == b.Containers[scope] })
	})
}

// MergePending never grants access or changes a live account. A person who
// signs in to one account again names it with id, and gets no other one.
func MergePending(existing, incoming []Binding, id string) ([]Binding, error) {
	if len(incoming) == 0 || len(incoming) > maxSites {
		return nil, denied
	}
	first := incoming[0]
	ids, hosts := map[string]bool{}, map[string]bool{}
	for _, b := range existing {
		ids[b.ID] = true
	}
	var verified []Binding
	count := 0
	for _, b := range incoming {
		count += len(b.Scopes)
		if !b.Pending || b.signInCredential() != nil || b.ID == "" || ids[b.ID] || hosts[b.Host] ||
			b.Provider != first.Provider || b.Token != first.Token || b.RefreshToken != first.RefreshToken ||
			b.Principal == "" || b.Principal != first.Principal || !b.safeLabel(b.Account.Account) ||
			b.Provider == "jira" && (!site.MatchString(b.Host) || !cloudID.MatchString(b.CloudID)) ||
			len(b.Scopes) == 0 || len(b.Scopes) > maxChoices || count > maxTotal {
			return nil, denied
		}
		if !b.reviewCurrent() {
			return nil, expired
		}
		ids[b.ID], hosts[b.Host] = true, true
		for i, scope := range b.Scopes {
			if !validScope(b.Provider, scope) || !number.MatchString(b.Containers[scope]) || slices.Contains(b.Scopes[:i], scope) {
				return nil, denied
			}
		}
		var err error
		if b.Replaces, err = replaces(existing, b, id); err == otherAccount {
			continue
		} else if err != nil {
			return nil, err
		}
		verified = append(verified, b)
	}
	if len(verified) == 0 {
		return nil, otherAccount
	}
	out := slices.DeleteFunc(slices.Clone(existing), func(b Binding) bool { return b.Provider == first.Provider && b.Pending && !b.Imported })
	return append(out, verified...), nil
}
