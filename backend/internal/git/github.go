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

// GitHubScope returns an identity for the authenticated GitHub adapter. Never
// hand the original URL to a network child, credential helper or renderer.
func GitHubScope(ctx context.Context, root string) (string, error) {
	if _, err := inspect(ctx, root, false); err != nil {
		return "", err
	}
	config, err := command(ctx, root, "config", "--local", "--no-includes", "--null", "--list")
	if err != nil {
		return "", ambiguousOrigin
	}
	var origin, push string
	for line := range strings.SplitSeq(config, "\x00") {
		key, value, _ := strings.Cut(line, "\n")
		lower := strings.ToLower(key)
		if strings.HasPrefix(lower, "url.") || strings.HasPrefix(lower, "include") || strings.HasPrefix(lower, "remote.origin.") && key != lower {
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
