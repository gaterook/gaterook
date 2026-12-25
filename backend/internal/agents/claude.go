package agents

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/disclaim"
)

const (
	claudeID      = "claude-desktop"
	claudeBundle  = "com.anthropic.claudefordesktop"
	anthropicTeam = "Q6L2SF6YDW"
)

var (
	claudeLogin   = errors.New("Sign in to a separate Claude Code profile to use it with Claude Desktop.")
	claudeEmail   = regexp.MustCompile(`^[^\p{C}\s@]{1,128}@[^\p{C}\s@]{1,128}$`)
	claudeVersion = regexp.MustCompile(`^(?:[2-9]|[1-9][0-9]{1,3})\.[0-9]{1,4}\.[0-9]{1,6}$`) // 2.0.0 or later
)

func claudePath() string {
	if p, ok := locations.Load(claudeID); ok {
		return p.(string)
	}
	return "/Applications/Claude.app"
}
func claudeLocate(ctx context.Context, path string) error {
	if runtime.GOOS != "darwin" || !filepath.IsAbs(path) {
		return unavailable
	}
	if filepath.Base(path) == "Claude.app" && isApp(ctx, path, claudeBundle) {
		locations.Store(claudeID, path)
		return nil
	}
	if verifiedClaudeCLI(ctx, path) {
		locations.Store(claudeID+":executable", path)
		return nil
	}
	return unavailable
}

func claudeLaunchDesktop(ctx context.Context) error {
	return launchApp(ctx, claudePath(), claudeBundle)
}

// The Desktop application never vouches for a program on PATH.
func verifiedClaudeCLI(ctx context.Context, path string) bool {
	st, err := os.Lstat(path)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0111 != 0 && st.Mode().Perm()&0022 == 0 && verifiedCode(ctx, path, "com.anthropic.claude-code", anthropicTeam)
}

func claudeBinary(ctx context.Context) (string, error) {
	if choice, ok := locations.Load(claudeID + ":executable"); ok {
		path := choice.(string)
		if !verifiedClaudeCLI(ctx, path) {
			return "", unavailable
		}
		return path, nil
	}
	home, err := os.UserHomeDir()
	if err != nil || runtime.GOOS != "darwin" || !filepath.IsAbs(home) {
		return "", unavailable
	}
	for _, candidate := range []string{filepath.Join(home, ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"} {
		path, e := filepath.EvalSymlinks(candidate)
		if e != nil || !filepath.IsAbs(path) {
			continue
		}
		if verifiedClaudeCLI(ctx, path) {
			return path, nil
		}
	}
	return "", unavailable
}

func claudeProfile(dir string) error {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || dir == "/" || os.MkdirAll(dir, 0700) != nil {
		return unavailable
	}
	canonical, e := filepath.EvalSymlinks(dir)
	st, err := os.Lstat(dir)
	if e != nil || canonical != dir || err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return unavailable
	}
	for _, file := range []string{"settings.json", "settings.local.json", ".mcp.json", "CLAUDE.md", ".claude", "commands", "agents", "skills", "plugins/installed_plugins.json", "plugins/known_marketplaces.json"} {
		if _, err := os.Lstat(filepath.Join(dir, file)); !os.IsNotExist(err) {
			return unavailable
		}
	}
	for _, file := range []string{".claude.json", ".credentials.json"} {
		st, e := os.Lstat(filepath.Join(dir, file))
		if os.IsNotExist(e) {
			continue
		}
		if e != nil || !st.Mode().IsRegular() || !singleLink(st) || st.Mode().Perm()&0077 != 0 {
			return unavailable
		}
	}
	return nil
}
func claudeEnv(dir, work string) []string {
	return []string{"CLAUDE_CONFIG_DIR=" + dir, "CLAUDE_CODE_TMPDIR=" + work, "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "CLAUDE_CODE_SDK_READS_SESSION_STATE=1", "DISABLE_TELEMETRY=1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", "DISABLE_ERROR_REPORTING=1"}
}

type claudeIdentity struct {
	LoggedIn                                               bool
	AuthMethod, APIProvider, ConfigDirectory, Email, OrgID string
	LoginExpiresAt                                         json.RawMessage
}

func (i claudeIdentity) valid(dir string, now time.Time) bool {
	if !i.LoggedIn || i.ConfigDirectory != dir || i.APIProvider != "firstParty" || !claudeEmail.MatchString(i.Email) || len(i.OrgID) > 160 || strings.ContainsAny(i.OrgID, "\x00\r\n") {
		return false
	}
	switch strings.ToLower(i.AuthMethod) {
	case "claude.ai", "claudeai", "oauth":
	default:
		return false
	}
	if len(i.LoginExpiresAt) != 0 && string(i.LoginExpiresAt) != "null" {
		var deadline time.Time
		if json.Unmarshal(i.LoginExpiresAt, &deadline) != nil {
			var ms int64
			if json.Unmarshal(i.LoginExpiresAt, &ms) != nil {
				return false
			}
			deadline = time.UnixMilli(ms)
		}
		if !deadline.After(now) {
			return false
		}
	}
	return true
}
func (i claudeIdentity) key() string { return "Claude Code\x00" + i.Email + "\x00" + i.OrgID }

// state covers all that the CLI answers from about its account. In the sandbox
// it has no Keychain, so that is two files of the profile. There is no state
// without both of them, with other configuration or once the login has ended.
func (i claudeIdentity) state(dir string) string {
	if claudeProfile(dir) != nil || !i.valid(dir, time.Now()) {
		return ""
	}
	return fileStates(filepath.Join(dir, ".claude.json"), filepath.Join(dir, ".credentials.json"))
}

// current reports whether the profile still has this account. The CLI is asked
// each time the state is another one, and callers at the same time share that.
func (i claudeIdentity) current(ctx context.Context, exe, dir string) func() bool {
	asked := shared(func() bool {
		other, err := claudeStatus(ctx, exe, dir)
		return err == nil && other.key() == i.key()
	})
	return func() bool {
		return unchanged(ctx, dir+"\x00"+i.key(), func() string { return i.state(dir) }, asked)
	}
}

func claudeStatus(ctx context.Context, exe, dir string) (claudeIdentity, error) {
	var account claudeIdentity
	if !verifiedClaudeCLI(ctx, exe) || claudeProfile(dir) != nil {
		return account, unavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	scratch, e := os.MkdirTemp(dir, "check-")
	if e != nil {
		return account, unavailable
	}
	defer os.RemoveAll(scratch)
	cmd, e := managedCmd(ctx, exe, dir, scratch, nil, []string{"--setting-sources", "", "--strict-mcp-config", "auth", "status", "--json"}, claudeEnv(dir, scratch), 0, claudeID)
	if e != nil {
		return account, e
	}
	raw, exit := boundedOutput(cmd, 65536)
	defer clear(raw)
	if ctx.Err() != nil || json.Unmarshal(raw, &account) != nil || account.ConfigDirectory != dir {
		return claudeIdentity{}, unavailable
	}
	if !account.LoggedIn {
		return claudeIdentity{}, claudeLogin
	}
	if exit != nil || !account.valid(dir, time.Now()) {
		return claudeIdentity{}, accountChanged
	}
	return account, nil
}

func claudeDiscover(ctx context.Context, dir string, cache CachedModels) App {
	app := App{ID: claudeID, Name: "Claude Desktop", Runner: "Claude Code", Installed: existing(claudePath()), Reason: "Install the Claude Desktop application and scan again."}
	if !app.Installed {
		return app
	}
	if !isApp(ctx, claudePath(), claudeBundle) {
		app.Reason = "GateRook could not recognize Claude Desktop. Install it again and scan again."
		return app
	}
	app.Desktop = true
	exe, err := claudeBinary(ctx)
	if err != nil {
		app.RunnerIssue = "unverified"
		app.Reason = "Install the signed Claude Code CLI to use the compatible runner."
		return app
	}
	app.Reason = "Check the isolated Claude Code profile and scan again."
	account, err := claudeStatus(ctx, exe, dir)
	if err == claudeLogin {
		app.Reason = claudeLogin.Error()
		app.CanSignIn = true
		return app
	}
	if err != nil {
		return app
	}
	binding := sessionKey(Request{Agent: claudeID, Profile: dir}, account.key())
	app.Identity = identity(claudeID, account.key())
	if cache.matches(binding, time.Now()) {
		app.modelCatalog = cache.modelCatalog
		if claudeVersion.MatchString(cache.ClaudeVersion) {
			app.Version = cache.ClaudeVersion
		}
		app.Binding, app.Account = binding, account.Email
		app.Ready, app.Reason = true, ""
		return app
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	scratch, err := os.MkdirTemp(dir, "inspect-")
	if err != nil {
		return app
	}
	defer os.RemoveAll(scratch)
	stream, err := openClaude(ctx, exe, dir, scratch, "", 0, Request{}, false)
	if err != nil {
		return app
	}
	defer stream.close()
	info, err := stream.initialize()
	if err != nil || !info.matches(account) {
		app.Reason = "The compatible runner could not verify the signed-in Claude Code account."
		return app
	}
	info.populateModels(&app)
	if len(app.Models) == 0 {
		app.Reason = "The compatible runner did not report any models."
		return app
	}
	app.Account = account.Email
	app.Binding = binding
	app.Ready = true
	app.Version = info.Version
	app.Reason = ""
	return app
}

// Only native approval of the named runner may reach this browser sign-in.
// Claude Code owns the login and its profile-scoped Keychain entry.
func claudeSignIn(ctx context.Context, dir string) error {
	if !isApp(ctx, claudePath(), claudeBundle) || claudeProfile(dir) != nil {
		return unavailable
	}
	exe, err := claudeBinary(ctx)
	if err != nil {
		return err
	}
	if _, err = claudeStatus(ctx, exe, dir); err != claudeLogin || !verifiedClaudeCLI(ctx, exe) {
		return accountChanged
	}
	work, err := os.MkdirTemp(dir, "login-")
	if err != nil {
		return unavailable
	}
	defer os.RemoveAll(work)
	cmd := disclaim.Command(ctx, exe, "--setting-sources", "", "--strict-mcp-config", "auth", "login")
	cmd.Dir = work
	cmd.Env = append([]string{"HOME=" + dir, "TMPDIR=" + work, "PATH=/usr/bin:/bin"}, claudeEnv(dir, work)...)
	if err := runBrowserLogin(ctx, cmd); err != nil {
		return err
	}
	_, err = claudeStatus(ctx, exe, dir)
	return err
}
