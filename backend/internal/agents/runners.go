package agents

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

// A GUI application and its compatible ACP executable have independent
// verification chains. Never select a shell wrapper by its command name.
type desktopSpec struct{ name, identifier, team string }
type providerSpec struct {
	id, name, runner, version, binary string
	apps                              []desktopSpec
	hosts, args, login                []string
}

var providers = map[string]providerSpec{
	"cursor": {
		id: "cursor", name: "Cursor", runner: "Cursor Agent CLI", version: "2026.12.15-99da7c2", binary: "cursor-agent",
		apps:  []desktopSpec{{"Cursor.app", "com.todesktop.230313mzl4w4u92", "VDXQ22DGB9"}},
		hosts: []string{"api2.cursor.sh", "api3.cursor.sh", "api4.cursor.sh", "api.cursor.com", "cursor.com", "authenticator.cursor.sh", "api.gcpp.cursor.sh"},
		args:  []string{"--disable-auto-update", "acp"}, login: []string{"--disable-auto-update", "login"},
	},
	"antigravity": {
		id: "antigravity", name: "Antigravity", runner: "Antigravity CLI", version: "1.5.25", binary: "agy",
		apps:  []desktopSpec{{"Antigravity.app", "com.google.antigravity", "EQHXZ8M8AV"}, {"Antigravity IDE.app", "com.google.antigravity-ide", "EQHXZ8M8AV"}},
		hosts: []string{"daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com", "oauth2.googleapis.com", "accounts.google.com", "www.googleapis.com", "antigravity-pa.googleapis.com"},
		args:  []string{"acp", "--process-per-session", "--disable-telemetry", "--include-default-customizations=false"},
		login: []string{"acp", "--login", "--disable-telemetry"},
	},
	"copilot": {
		id: "copilot", name: "GitHub Copilot", runner: "GitHub Copilot CLI", version: "1.0.129", binary: "copilot",
		apps:  []desktopSpec{{"GitHub Copilot.app", "com.github.githubapp", "VEKTX9H2N7"}},
		hosts: []string{"github.com", "api.github.com", "api.githubcopilot.com", "api.individual.githubcopilot.com", "api.business.githubcopilot.com", "api.enterprise.githubcopilot.com", "copilot-proxy.githubusercontent.com"},
		args:  []string{"--acp", "--disable-builtin-mcps", "--disable-client-telemetry", "--no-auto-update", "--disallow-temp-dir", "--allow-tool=gaterook", "--deny-tool=shell", "--deny-tool=read", "--deny-tool=write"},
		login: []string{"login", "--web-flow", "--host", "https://github.com"},
	},
}

func (p providerSpec) desktop(ctx context.Context) (desktopSpec, string, bool) {
	for _, app := range p.apps {
		path := filepath.Join("/Applications", app.name)
		if chosen, ok := locations.Load(p.id); ok {
			path = chosen.(string)
			if filepath.Base(path) != app.name {
				continue
			}
		}
		if verifyApp(ctx, path, app.identifier, app.team) {
			return app, path, true
		}
	}
	return desktopSpec{}, "", false
}

func LaunchDesktop(ctx context.Context, id string) error {
	if id == "claude-desktop" {
		return claudeLaunchDesktop(ctx)
	}
	p, ok := providers[id]
	if !ok {
		return unavailable
	}
	app, path, ok := p.desktop(ctx)
	if !ok {
		return unavailable
	}
	return launchApp(ctx, path, app.identifier, app.team)
}

func (p providerSpec) locate(ctx context.Context, path string) error {
	for _, app := range p.apps {
		if filepath.Base(path) == app.name && verifyApp(ctx, path, app.identifier, app.team) {
			locations.Store(p.id, path)
			return nil
		}
	}
	if _, ok := p.verifyRunner(ctx, path); ok {
		locations.Store(p.id+":executable", path)
		return nil
	}
	return unavailable
}

func (p providerSpec) resolve(ctx context.Context, dir string) (string, error) {
	exe, issue := p.findRunner(ctx, dir)
	if issue != "" {
		return "", unavailable
	}
	return exe, nil
}

// Distinguish a missing CLI from a rejected candidate without sending paths
// or details of the signature checks to the renderer.
func (p providerSpec) findRunner(ctx context.Context, dir string) (string, string) {
	home, e := os.UserHomeDir()
	if e != nil || !filepath.IsAbs(home) || runtime.GOOS != "darwin" {
		return "", "unverified"
	}
	candidates := []string{filepath.Join(home, ".local", "bin", p.binary), filepath.Join("/opt/homebrew/bin", p.binary), filepath.Join("/usr/local/bin", p.binary)}
	if p.id == "cursor" {
		candidates = append(candidates, filepath.Join(home, ".local", "share", "cursor-agent", "versions", p.version, p.binary))
	}
	if p.id == "copilot" {
		candidates = append([]string{copilotTarget(dir)}, candidates...)
		for _, base := range []string{"/opt/homebrew", "/usr/local", filepath.Join(home, ".local")} {
			candidates = append(candidates, filepath.Join(base, "lib/node_modules/@github/copilot/node_modules/@github", "copilot-darwin-"+runtime.GOARCH, "copilot"), filepath.Join(base, "lib/node_modules/@github", "copilot-darwin-"+runtime.GOARCH, "copilot"))
		}
	}
	if chosen, ok := locations.Load(p.id + ":executable"); ok {
		candidates = []string{chosen.(string)}
	}
	issue := "missing"
	seen := map[string]bool{}
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if _, err := os.Lstat(c); !os.IsNotExist(err) {
			issue = "unverified"
		}
		path, err := filepath.EvalSymlinks(c)
		if err != nil || seen[path] {
			continue
		}
		seen[path] = true
		if exe, ok := p.verifyRunner(ctx, path); ok {
			return exe, ""
		}
	}
	return "", issue
}
func (p providerSpec) verifyRunner(ctx context.Context, path string) (string, bool) {
	st, e := os.Lstat(path)
	if e != nil || !filepath.IsAbs(path) || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 || st.Mode().Perm()&0022 != 0 {
		return "", false
	}
	switch p.id {
	case "antigravity":
		return path, verifiedCode(ctx, path, "cli", "EQHXZ8M8AV")
	case "copilot":
		return path, verifiedCode(ctx, path, "copilot", "VEKTX9H2N7")
	case "cursor":
		dir := filepath.Dir(path)
		if filepath.Base(dir) != p.version || filepath.Base(path) != "cursor-agent" || runtime.GOARCH != "arm64" {
			return "", false
		}
		node := filepath.Join(dir, "node")
		return node, verifiedCode(ctx, node, "node", "HX7739G8FX") && cursorPackage(ctx, dir)
	}
	return "", false
}

// Cursor's launcher is an unsigned shell script. Invoke only signed Node
// with the exact complete payload of the 2026.12.15-99da7c2 macOS arm64
// package. The provider archive SHA-256 is d2b3a158776ff32817672cce28e516bf9a0d0e589c7ee37e93ff5c7cf6f1a9dd.
// The package fingerprint covers sorted relative names, NUL, lowercase
// SHA-256 of each file and LF. The runtime's .running markers are excluded.
func cursorPackage(ctx context.Context, dir string) bool {
	const expected = "e78ebe5906afb0631e12f5603e012d57a57f3c15a2cd1f70585b18aee2261e89"
	names := []string{}
	var bytes int64
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || ctx.Err() != nil || d.Type()&os.ModeSymlink != 0 {
			return unavailable
		}
		if path == filepath.Join(dir, ".running") && d.IsDir() {
			return filepath.SkipDir
		}
		i, e := d.Info()
		if e != nil || i.Mode().Perm()&0022 != 0 {
			return unavailable
		}
		if d.IsDir() {
			return nil
		}
		if !i.Mode().IsRegular() || !singleLink(i) || len(names) >= 361 {
			return unavailable
		}
		bytes += i.Size()
		if bytes > 600<<20 {
			return unavailable
		}
		names = append(names, strings.TrimPrefix(path, dir+"/"))
		return nil
	})
	if err != nil || len(names) != 361 {
		return false
	}
	slices.Sort(names)
	sum := sha256.New()
	for _, name := range names {
		if ctx.Err() != nil {
			return false
		}
		file, e := os.Open(filepath.Join(dir, name))
		if e != nil {
			return false
		}
		digest := sha256.New()
		_, e = io.Copy(digest, io.LimitReader(file, 600<<20))
		file.Close()
		if e != nil {
			return false
		}
		io.WriteString(sum, name+"\x00"+hex.EncodeToString(digest.Sum(nil))+"\n")
	}
	return hex.EncodeToString(sum.Sum(nil)) == expected
}

func (p providerSpec) currentExecutable(ctx context.Context, exe string) bool {
	path := exe
	if p.id == "cursor" {
		path = filepath.Join(filepath.Dir(exe), "cursor-agent")
	}
	current, ok := p.verifyRunner(ctx, path)
	return ok && current == exe
}
