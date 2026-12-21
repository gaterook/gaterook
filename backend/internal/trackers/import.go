package trackers

import (
	"context"
	"slices"
	"strings"
)

// VerifyImport is callable only with a vault-owned binding selected through
// native approval. Refuse a different provider identity before reading scopes.
func VerifyImport(ctx context.Context, b Binding, selection string) (Binding, error) {
	return (&client{ctx: ctx, transport: direct}).verifyImport(b, selection)
}
func (c *client) verifyImport(b Binding, selection string) (Binding, error) {
	if b.ID == "" || b.Principal == "" || len(selection) > 4096 || !b.Imported || b.Pending || len(b.Scopes) != 0 {
		return Binding{}, denied
	}
	c.Binding = b
	c.collectNames = true
	c.Containers = map[string]string{}
	c.ScopeNames = map[string]string{}
	for part := range strings.SplitSeq(selection, ",") {
		s := strings.TrimSpace(part)
		if b.Provider == "github" {
			s = strings.ToLower(s)
		}
		if !validScope(b.Provider, s) || slices.Contains(c.Scopes, s) || len(c.Scopes) >= 20 {
			return Binding{}, invalid
		}
		c.Scopes = append(c.Scopes, s)
	}
	if err := c.verify(); err != nil {
		return Binding{}, err
	}
	for _, s := range c.Scopes {
		if err := c.selectScope(s, true); err != nil {
			return Binding{}, err
		}
	}
	return c.Binding, nil
}
