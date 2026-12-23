package trackers

import (
	"context"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// byCLI is the method of an account that the GitHub CLI keeps. Its binding lasts
// for one request and has no token.
const (
	byCLI     = "cli"
	cliPrefix = "gh/"
)

// publisher is the client for pull requests.
func publisher(ctx context.Context) *client {
	c := live(ctx)
	c.copies = github.Copies
	return c
}

// selectRepository takes the account that acts on this repository: the one that
// the GitHub CLI is signed in with, or else the one connected in the settings.
// The error says what is missing for the first of them. The caller goes on with
// the reads in next.
func (c *client) selectRepository(bindings []Binding, scope, binding string, next ...string) error {
	reason := denied
	if c.copies != nil && (binding == "" || strings.HasPrefix(binding, cliPrefix)) {
		reason = programs.Missing("gh")
		settings := c.transport
		for cli := range c.copies(c.ctx) {
			c.transport = cli
			err := c.signedIn(scope, binding, next)
			if err == nil || err != github.SignedOut && err != denied {
				return err
			}
			if reason != denied {
				reason = err
			}
		}
		c.transport = settings
		if c.ctx.Err() != nil {
			return contextFailure(c.ctx, unavailable)
		}
	}
	var id string
	for _, b := range bindings {
		if !b.Publishes(scope) {
			continue
		}
		if id != "" || binding != "" && b.ID != binding {
			return reason
		}
		id = b.ID
	}
	if id == "" {
		return reason
	}
	err := c.bind(id, bindings)
	if err == nil {
		err = c.selectScope(scope, false)
	}
	if err == denied || err == authRequired || err == expired {
		if reason != denied {
			return reason
		}
	}
	return err
}

// Publishes tells whether an account of the settings acts on a repository.
func (b Binding) Publishes(scope string) bool {
	return b.Provider == "github" && !b.Pending && slices.Contains(b.Scopes, scope)
}

// signedIn checks the account of the selected copy and that it sees the
// repository. No earlier grant names one, so the origin of the checkout decides.
func (c *client) signedIn(scope, binding string, next []string) error {
	c.ahead(append(next, "/user", "/repos/"+scope)...)
	c.Binding = Binding{Account: Account{Provider: "github", Method: byCLI, Host: "github.com", Scopes: []string{scope}}, Containers: map[string]string{}}
	if err := c.verifyAccount(); err != nil {
		return err
	}
	if c.ID = cliPrefix + c.Principal; binding != "" && c.ID != binding {
		return denied
	}
	return c.selectScope(scope, true)
}

func (c *client) ahead(paths ...string) {
	if cli, ok := c.transport.(*github.CLI); ok {
		cli.Ahead(c.ctx, paths...)
	}
}
