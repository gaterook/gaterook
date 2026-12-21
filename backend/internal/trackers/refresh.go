package trackers

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Refresh is called under the workspace binding lock. The caller must
// compare-and-swap a changed slice before use, even when an error accompanies
// it. A rotation with a lost or unverified result retires the old tokens.
func Refresh(ctx context.Context, bindings []Binding, id string) (bool, error) {
	return refresh(ctx, bindings, id, direct)
}

func refresh(ctx context.Context, bindings []Binding, id string, transport http.RoundTripper) (bool, error) {
	parts := strings.Split(id, ".")
	if id == "" || len(parts) != 1 && (len(parts) != 4 || !number.MatchString(parts[1]) ||
		!number.MatchString(parts[2]) || !number.MatchString(parts[3])) {
		return false, invalid
	}
	index := slices.IndexFunc(bindings, func(b Binding) bool { return b.ID == parts[0] })
	if index < 0 {
		return false, denied
	}
	b := bindings[index]
	if b.Pending || b.Method != "signin" || b.Provider != "jira" {
		return false, nil
	}
	if b.signInCredential() != nil || b.Principal == "" || !site.MatchString(b.Host) || !cloudID.MatchString(b.CloudID) ||
		len(b.Scopes) == 0 || len(b.Scopes) > 20 || len(b.Containers) != len(b.Scopes) {
		return false, denied
	}
	inScope := len(parts) == 1
	for _, scope := range b.Scopes {
		if !validScope(b.Provider, scope) || !number.MatchString(b.Containers[scope]) {
			return false, denied
		}
		if len(parts) == 4 && b.Containers[scope] == parts[1] {
			inScope = true
		}
	}
	if !inScope {
		return false, denied
	}
	if time.Until(b.ExpiresAt) > time.Minute {
		return false, nil
	}
	if ctx.Err() != nil {
		return false, contextFailure(ctx, cancelled)
	}
	next, err := exchange(ctx, "jira", grantRequest{GrantType: "refresh_token", RefreshToken: b.RefreshToken}, transport)
	if err == rateLimited {
		return false, err
	}
	// Preserve the account anchor on a failed refresh. Only the same
	// identity may reconnect, and no old token may be used in the interim.
	bindings[index].Token, bindings[index].RefreshToken = "", ""
	if err != nil {
		return true, err
	}
	b.Token, b.RefreshToken, b.ExpiresAt = next.Token, next.RefreshToken, next.ExpiresAt
	c := client{ctx: ctx, transport: transport, Binding: b}
	if err := c.verify(); err != nil {
		return true, err
	}
	for _, scope := range b.Scopes {
		if err := c.selectScope(scope, false); err != nil {
			return true, err
		}
	}
	if ctx.Err() != nil || !time.Now().Before(c.ExpiresAt) {
		return true, contextFailure(ctx, expired)
	}
	bindings[index] = c.Binding
	return true, nil
}
