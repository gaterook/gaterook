package git

import (
	"context"
	"errors"
	"regexp"
	"strings"
)

var (
	githubRemote    = regexp.MustCompile(`^(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/([a-zA-Z0-9_.-]{1,104})$`)
	ambiguousOrigin = errors.New("Use one unambiguous github.com origin and the same GitHub repository for pushes.")
)

func githubIdentity(raw string) string {
	parts := githubRemote.FindStringSubmatch(raw)
	if parts == nil || strings.Contains(parts[1], "--") {
		return ""
	}
	repo := strings.TrimSuffix(parts[2], ".git")
	if len(repo) == 0 || len(repo) > 100 || repo == "." || repo == ".." || strings.HasSuffix(strings.ToLower(repo), ".git") {
		return ""
	}
	return parts[1] + "/" + repo
}

// GitHubScope returns an identity for the authenticated GitHub adapter and for
// Push. Never hand the original URL to a network child, credential helper or
// renderer. An origin with SSH only names the repository.
func GitHubScope(ctx context.Context, root string) (string, error) {
	if _, err := inspect(ctx, root, false); err != nil {
		return "", err
	}
	config, err := command(ctx, root, "config", "--show-scope", "--null", "--list")
	if err != nil {
		return "", ambiguousOrigin
	}
	var origin, push string
	for _, s := range parse(config) {
		value, lower := s.value, s.name()
		if strings.HasPrefix(lower, "url.") || strings.HasPrefix(lower, "include") || strings.HasPrefix(lower, "remote.origin.") && s.key != lower {
			return "", ambiguousOrigin
		}
		switch lower {
		case "remote.origin.url":
			if origin != "" {
				return "", ambiguousOrigin
			}
			origin = githubIdentity(value)
			if origin == "" {
				return "", ambiguousOrigin
			}
		case "remote.origin.pushurl":
			if push != "" {
				return "", ambiguousOrigin
			}
			push = githubIdentity(value)
			if push == "" {
				return "", ambiguousOrigin
			}
		case "remote.origin.mirror", "remote.origin.receivepack", "remote.origin.uploadpack", "remote.origin.vcs", "remote.pushdefault":
			return "", ambiguousOrigin
		}
	}
	if origin == "" || push != "" && !strings.EqualFold(origin, push) {
		return "", ambiguousOrigin
	}
	return strings.ToLower(origin), nil
}

// OriginBranches lists branches seen on origin without contacting the remote.
func (r Repository) OriginBranches(ctx context.Context) ([]string, error) {
	refs, err := command(ctx, r.Root, "for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/origin/")
	if err != nil {
		return nil, err
	}
	return strings.Fields(refs), nil
}

// Fetched returns the commit that the last fetch or push found on a branch of
// origin, and nothing without one. The repository keeps it, so it says nothing
// certain about GitHub.
func Fetched(ctx context.Context, root, branch string) string {
	return commitOf(ctx, root, "refs/remotes/origin/"+branch)
}

// Tip returns the newest commit of a local branch, and nothing without one.
func Tip(ctx context.Context, root, branch string) string {
	return commitOf(ctx, root, "refs/heads/"+branch)
}

func commitOf(ctx context.Context, root, ref string) string {
	commit, _ := command(ctx, root, "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	return strings.TrimSpace(commit)
}
