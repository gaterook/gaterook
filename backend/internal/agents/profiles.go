package agents

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Old, unprefixed bindings continue to use the original workspace profile.
// Only these fixed sibling directories can be selected. The profile path is
// also covered by the session key and is checked again before every turn.
const (
	localBinding = "cli:"
	extraBinding = "extra:"
)

func usesCLIAccount(dir string) bool   { return filepath.Base(filepath.Dir(dir)) == "cli-defaults" }
func usesExtraProfile(dir string) bool { return filepath.Base(filepath.Dir(dir)) == "additional" }

func CLIProfile(base string) string {
	return filepath.Join(filepath.Dir(base), "cli-defaults", filepath.Base(base))
}

func ExtraProfile(base string) string {
	return filepath.Join(filepath.Dir(base), "additional", filepath.Base(base))
}

func ProfileForBinding(base, binding string) string {
	switch {
	case strings.HasPrefix(binding, localBinding):
		return CLIProfile(base)
	case strings.HasPrefix(binding, extraBinding):
		return ExtraProfile(base)
	}
	return base
}

// DiscoverApp is for the account chooser. Connection and execution use
// InspectApp on just the requested profile, with no fallback to another user.
func DiscoverApp(ctx context.Context, id, binding string, cache CachedModels, selected ...string) App {
	base := profilePath(selected...)
	if ctx.Err() != nil || !filepath.IsAbs(base) || !Supported(id) {
		return InspectApp(ctx, id, selected...)
	}
	if p, ok := providers[id]; ok {
		app, _ := p.scan(ctx, privateProfile(id, base), &binding)
		if app.Binding == binding {
			cache.AttachACP(&app)
		}
		return app.withOffer(ctx)
	}
	return discoverProfiles(id, base, binding, func(dir string) App {
		return inspectWithModels(ctx, id, cache, dir)
	}).withOffer(ctx)
}

func SupportsCLIAccount(id string) bool {
	return id == "cursor" || id == "codex" || id == "antigravity"
}

// Probe existing profiles concurrently. The spare workspace is created only
// after an explicit click, including when the CLI and workspace have the same
// user. An unavailable or unverified account never becomes a sign-in target.
func discoverProfiles(id, base, binding string, inspect func(string) App) App {
	var managed, local, extra App
	var work sync.WaitGroup
	work.Go(func() { managed = inspect(base) })
	if SupportsCLIAccount(id) {
		work.Go(func() { local = inspect(CLIProfile(base)) })
	}
	spare := ExtraProfile(base)
	path := spare
	if filepath.Base(base) == "codex" {
		path = privateProfile(id, spare)
	}
	_, err := os.Lstat(path)
	if err == nil {
		work.Go(func() { extra = inspect(spare) })
	}
	work.Wait()
	if os.IsNotExist(err) && managed.Ready {
		extra = App{ID: id, Name: managed.Name, Runner: managed.Runner, Desktop: managed.Desktop, Installed: managed.Installed, Version: managed.Version, Extra: true, CanSignIn: true}
	}
	return chooseProfiles(binding, managed, local, extra)
}

func chooseProfiles(binding string, managed, local, extra App) App {
	profiles := []App{local, managed, extra}
	primary := managed
	for _, app := range profiles {
		if !app.Ready || app.Account == "" || app.Binding == "" {
			continue
		}
		if binding == "" || app.Binding == binding {
			primary = app
			break
		}
		if !primary.Ready || strings.HasPrefix(binding, localBinding) && app.Local || strings.HasPrefix(binding, extraBinding) && app.Extra {
			primary = app
		}
	}
	if !primary.Ready {
		// All profiles start the same program, so a sign-in would not help.
		for _, app := range profiles {
			if app.RunnerIssue != "" {
				return app
			}
		}
		// The account of a CLI stays the one of this connection while it cannot
		// be confirmed, for example without a network. It is not signed out, and
		// another sign-in would leave its conversations behind.
		if strings.HasPrefix(binding, localBinding) && local.Installed && !local.signedOut {
			primary = local
			if managed.CanSignIn {
				primary.Alternate = &managed
			}
		}
		return primary
	}
	for _, other := range profiles {
		if other.Local == primary.Local && other.Extra == primary.Extra {
			continue
		}
		if other.Ready && other.Account != "" && other.Account != primary.Account && other.Binding != "" {
			primary.Alternate = &other
			break
		}
		if !other.Local && other.CanSignIn && primary.Alternate == nil {
			primary.Alternate = &other
		}
	}
	return primary
}
