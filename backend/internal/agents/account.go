package agents

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/disclaim"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

var (
	acpLogin            = errors.New("Sign in to the verified runner in a separate workspace profile.")
	identityUnavailable = errors.New("The runner did not confirm the current account. Check its sign-in and scan again.")

	terminalStyle   = regexp.MustCompile("\x1b\\[[0-9;?]*[ -/]*[@-~]")
	providerAddress = regexp.MustCompile(`^[a-zA-Z0-9._%+~-]{1,128}@[a-zA-Z0-9.-]{1,128}$`)
	cursorUserID    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:|-]{0,255}$`)
	githubLogin     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$`)
)

func (p providerSpec) prepare(exe, dir string, args []string) ([]string, []string) {
	switch p.id {
	case "cursor":
		args = append([]string{"--disable-sigusr1", filepath.Join(filepath.Dir(exe), "index.js")}, args...)
		env := []string{"CURSOR_INVOKED_AS=cursor-agent", "CURSOR_CONFIG_DIR=" + cmp.Or(p.settings, dir+"/.cursor"),
			"CURSOR_DATA_DIR=" + dir + "/.cursor", "CURSOR_PROJECT_DIR=" + dir + "/.cursor/projects",
			"CURSOR_AGENT_DISABLE_DEBUG_LOG=1", "NODE_USE_ENV_PROXY=1"}
		if !usesCLIAccount(dir) {
			env = append(env, "AGENT_CLI_CREDENTIAL_STORE=file")
		}
		return args, env
	case "copilot":
		return args, []string{"COPILOT_HOME=" + dir + "/.copilot", "COPILOT_AUTO_UPDATE=false"}
	default:
		return args, []string{"AGY_CLI_DISABLE_AUTO_UPDATE=true"}
	}
}

func safeACPProfile(dir string) error {
	if checkProfile(dir) != nil {
		return unavailable
	}
	for _, name := range []string{".cursor", ".copilot", ".gemini", ".gemini/config", ".gemini/antigravity-cli"} {
		if st, e := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(e) && (e != nil || !st.IsDir()) {
			return unavailable
		}
	}
	for _, name := range []string{".cursor/mcp.json", ".cursor/hooks.json", ".cursor/rules", ".copilot/mcp-config.json", ".copilot/hooks", ".copilot/plugins", ".gemini/GEMINI.md", ".gemini/extensions"} {
		if _, e := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(e) {
			return unavailable
		}
	}
	for _, credential := range []string{".cursor/auth.json", ".copilot/config.json", antigravityAuth} {
		if usesCLIAccount(dir) && filepath.Base(dir) == "antigravity" && credential == antigravityAuth {
			continue // checkProfile already verified the exact mapped credential.
		}
		if st, e := os.Lstat(filepath.Join(dir, credential)); !os.IsNotExist(e) && (e != nil || !st.Mode().IsRegular() || !singleLink(st) || st.Mode().Perm()&0077 != 0) {
			return unavailable
		}
	}
	// Antigravity creates an empty MCP config in a clean profile.
	path := filepath.Join(dir, ".gemini/config/mcp_config.json")
	if st, e := os.Lstat(path); !os.IsNotExist(e) {
		if e != nil || !st.Mode().IsRegular() || st.Size() > 256 || !singleLink(st) {
			return unavailable
		}
		b, e := os.ReadFile(path)
		if e != nil {
			return unavailable
		}
		switch strings.Join(strings.Fields(string(b)), "") {
		case "", "{}", `{"mcpServers":{}}`:
		default:
			return unavailable
		}
	}
	return nil
}

func (p providerSpec) command(ctx context.Context, exe, dir, scratch string, args []string, port int) (*exec.Cmd, error) {
	args, env := p.prepare(exe, dir, args)
	if p.id == "cursor" {
		env = append(env, "AGENT_CLI_LOG_PATH="+filepath.Join(scratch, "cli.log"))
	}
	return managedCmd(ctx, exe, dir, scratch, p.hosts, args, env, port, p.id)
}

func (p providerSpec) signIn(ctx context.Context, dir string) error {
	// Discover once for this click. Keep the verified path local to this
	// request and recheck the executable immediately before launching it.
	target, exe := p.discover(ctx, dir)
	if target.Ready {
		return ErrSignInStale
	}
	if !target.CanSignIn || exe == "" {
		return unavailable
	}
	// Only this explicit, native-confirmed operation can invoke a browser.
	// Provider-owned sign-in never inherits the developer's shell or tokens,
	// nor the permissions of GateRook: it runs outside of the sandbox.
	if !p.currentExecutable(ctx, exe) || safeACPProfile(dir) != nil || p.id == "copilot" && keepCopilotLogin(dir) != nil {
		return unavailable
	}
	defer enter(dir)()
	args, env := p.prepare(exe, dir, p.login)
	cmd := disclaim.Command(ctx, exe, args...)
	cmd.Dir = dir
	cmd.Env = append([]string{"PATH=/usr/bin:/bin", "HOME=" + dir, "XDG_CONFIG_HOME=" + dir + "/config", "XDG_CACHE_HOME=" + dir + "/cache", "XDG_DATA_HOME=" + dir + "/data"}, env...)
	if p.id == "antigravity" {
		return runAntigravityLogin(ctx, cmd)
	}
	if p.id == "cursor" {
		return runCursorLogin(ctx, cmd, func(check context.Context) bool {
			account, err := p.account(check, exe, dir)
			return err == nil && account != ""
		})
	}
	return runBrowserLogin(ctx, cmd)
}

// validate returns the version of a runner that GateRook can work with.
func (p providerSpec) validate(ctx context.Context, exe, dir string) (version string, err error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	err = p.probe(ctx, exe, dir, func(agent *acpSession, _ string) { version = agent.version() })
	return version, err
}

// Reuse the verified handshake when discovering a connected account's models.
func (p providerSpec) probe(ctx context.Context, exe, dir string, inspect func(*acpSession, string)) error {
	scratch, remove, err := p.scratch(dir)
	if err != nil {
		return unavailable
	}
	defer remove()
	version := []string{"--version"}
	if p.id == "cursor" {
		version = []string{"--disable-auto-update", "--version"}
	}
	cmd, err := p.command(ctx, exe, dir, scratch, version, 0)
	if err != nil {
		return err
	}
	b, err := boundedOutput(cmd, 256<<10)
	if err != nil || !p.versionOK(string(b)) {
		return unavailable
	}
	agent, err := p.start(ctx, exe, dir, scratch, 0)
	if err != nil {
		return err
	}
	defer agent.close()
	inspect(agent, scratch)
	return nil
}

func (p providerSpec) versionOK(out string) bool {
	line, _, _ := strings.Cut(strings.TrimSpace(out), "\n")
	if p.id == "copilot" {
		version, ok := strings.CutPrefix(line, p.runner+" ")
		return ok && p.accepts(strings.TrimSuffix(version, "."))
	}
	return p.accepts(line)
}

var release = regexp.MustCompile(`^(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+][0-9A-Za-z.+-]{1,64})?$`)

// since tells whether a version is the lowest that GateRook works with or a later one.
// The developer updates the CLIs, and most of them also update themselves.
func since(version, lowest string) bool {
	found := release.FindStringSubmatch(version)
	return version == lowest || found != nil && slices.Compare(numbers(found[1]), numbers(lowest)) > 0
}

// accepts tells whether GateRook works with this version of the runner.
func (p providerSpec) accepts(version string) bool {
	return version == p.version || p.later && since(version, p.version)
}

// needs names the runner with the versions that GateRook works with.
func (p providerSpec) needs() string {
	if p.later {
		return p.runner + " " + p.version + " or later"
	}
	return p.runner + " " + p.version
}

func (p providerSpec) findApp(ctx context.Context, dir string) (App, string) {
	app := App{ID: p.id, Name: p.name, Runner: p.runner, Reason: "Install the " + p.name + " application."}
	for _, candidate := range p.apps {
		app.Installed = app.Installed || existing(filepath.Join("/Applications", candidate.name))
	}
	// The desktop app and the CLI package are independent. Do both checks
	// before running any command, even when only one account is needed.
	desktop := make(chan bool, 1)
	go func() {
		_, _, ok := p.desktop(ctx)
		desktop <- ok
	}()
	exe, issue := p.findRunner(ctx, dir)
	if !<-desktop {
		return app, ""
	}
	app.Desktop, app.Installed = true, true
	if issue != "" {
		app.RunnerIssue = issue
		app.Reason = "The desktop app is installed. Locate " + p.needs() + " to run tasks."
		if issue == "unverified" {
			app.Reason = "GateRook could not verify the CLI. Locate a signed copy of " + p.needs() + "."
		}
		app.CanInstall = p.id == "copilot" && canInstallCopilot(dir)
		return app, ""
	}
	return app, exe
}

func (p providerSpec) discover(ctx context.Context, dir string) (App, string) {
	return p.scan(ctx, dir, nil)
}

func (p providerSpec) scan(ctx context.Context, dir string, binding *string) (App, string) {
	ctx, cancel := context.WithTimeout(ctx, 28*time.Second)
	defer cancel()
	app, exe := p.findApp(ctx, dir)
	if exe == "" {
		return app, ""
	}
	version, err := "", safeACPProfile(dir)
	if err == nil {
		version, err = p.validate(ctx, exe, dir)
	}
	if err != nil {
		app.RunnerIssue = "protocol"
		app.Reason = "Check the private profile and the version of the CLI. GateRook works with " + p.needs() + "."
		return app, ""
	}
	app.Version = version
	// Recheck the exact package after the handshake, immediately before account access.
	if !p.currentExecutable(ctx, exe) {
		app.RunnerIssue = "unverified"
		app.Reason = "The CLI changed during discovery. Scan again."
		return app, ""
	}
	if binding != nil {
		return discoverProfiles(p.id, dir, *binding, func(path string) App {
			return p.inspectAccount(ctx, exe, path, app).withProfile(path)
		}), ""
	}
	app = p.inspectAccount(ctx, exe, dir, app)
	if app.CanSignIn {
		return app, exe
	}
	return app, ""
}

func (p providerSpec) inspectAccount(ctx context.Context, exe, dir string, app App) App {
	account, err := p.profileStatus(ctx, exe, dir)
	if err != nil {
		app.CanSignIn = errors.Is(err, acpLogin)
		app.Reason = identityUnavailable.Error()
		if app.CanSignIn {
			app.Reason = acpLogin.Error()
		}
		return app
	}
	app.Account, _, _ = strings.Cut(account, "\x00")
	app.Binding, app.Identity = sessionKey(Request{Agent: p.id, Profile: dir}, account), identity(p.id, account)
	app.Reason = ""
	app.Ready = true
	return app
}

// The runner authenticates the account. A file's presence, a GUI title and
// a successful ACP handshake cannot establish the recipient of a message.
func (p providerSpec) account(ctx context.Context, exe, dir string) (string, error) {
	if !p.currentExecutable(ctx, exe) {
		return "", identityUnavailable
	}
	return p.profileStatus(ctx, exe, dir)
}

// loginState covers what a runner answers from about its account: its login and,
// for Cursor, the chosen team. The service has the last word, so each state ends
// after five minutes at the latest. A profile without a login has none.
func (p providerSpec) loginState(dir string, now time.Time) string {
	if safeACPProfile(dir) != nil {
		return ""
	}
	var login []string
	switch p.id {
	case "cursor":
		auth := filepath.Join(dir, ".cursor/auth.json")
		if usesCLIAccount(dir) {
			auth, _, _ = cursorKeychain(dir)
		}
		// Each start of a session also writes the settings, with new times.
		login = []string{fileStates(auth), contentState(dir, ".cursor/cli-config.json", "authInfo")}
	case "copilot":
		// Each start writes this file again, also one that only asks.
		login = []string{contentState(dir, ".copilot/config.json", "")}
	case "antigravity":
		saved, _ := readAgyLogin(dir)
		login = []string{saved.account()}
	}
	if len(login) == 0 || slices.Contains(login, "") {
		return ""
	}
	return fmt.Sprint(login, now.Unix()/300)
}

// current returns a check for an account that was confirmed at the state known.
// Asking starts the runner, so that happens only once the state is another one.
// Callers at the same time share a question.
func (p providerSpec) current(ctx context.Context, dir, known string, ask func() bool) func() bool {
	return shared(func() bool {
		login := p.loginState(dir, time.Now())
		if login == "" || login != known {
			if !ask() {
				return false
			}
			known = login
		}
		return ctx.Err() == nil
	})
}

func (p providerSpec) profileStatus(ctx context.Context, exe, dir string) (string, error) {
	if safeACPProfile(dir) != nil {
		if usesCLIAccount(dir) {
			if _, err := localAuth(dir, p.id); errors.Is(err, os.ErrNotExist) {
				return "", acpLogin
			}
		}
		return "", identityUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	scratch, remove, err := p.scratch(dir)
	if err != nil {
		return "", unavailable
	}
	defer remove()
	var args []string
	switch p.id {
	case "cursor":
		args = []string{"--disable-auto-update", "status", "--format", "json"}
	case "copilot":
		args = []string{"--headless", "--stdio", "--no-auto-update", "--disable-client-telemetry", "--disable-builtin-mcps"}
	case "antigravity":
		args = []string{"usage", "--json"}
	}
	cmd, err := p.command(ctx, exe, dir, scratch, args, 0)
	if err != nil {
		return "", err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &boundedDiagnostic{out: &stderr}
	if p.id == "copilot" {
		return copilotStatus(cmd)
	}
	var login agyLogin
	if p.id == "antigravity" {
		login, _ = readAgyLogin(dir)
	}
	b, err := boundedOutput(cmd, 256<<10)
	defer clear(b)
	text := terminalStyle.ReplaceAllString(string(b)+"\n"+stderr.String(), "")
	if strings.Contains(strings.ToLower(text), "not logged in") || strings.Contains(text, "Please sign in to view account usage") {
		return "", acpLogin
	}
	if err != nil {
		return "", identityUnavailable
	}
	if p.id == "antigravity" {
		return agyIdentity(dir, login, b)
	}
	return parseAccount(p.id, b)
}

type boundedDiagnostic struct{ out *bytes.Buffer }

func (b *boundedDiagnostic) Write(p []byte) (int, error) {
	if b.out.Len() < 8192 {
		b.out.Write(p[:min(len(p), 8192-b.out.Len())])
	}
	return len(p), nil
}

// Cursor's GetMeResponse uses int32 IDs. Older runners also return opaque
// strings. Never round a numeric ID or accept the protobuf default of zero.
func cursorID(raw json.RawMessage) string {
	value := string(raw)
	if len(raw) > 0 && raw[0] == '"' {
		if json.Unmarshal(raw, &value) != nil || !cursorUserID.MatchString(value) {
			return ""
		}
		if strings.Trim(value, "0123456789") != "" {
			return value
		}
	}
	n, err := strconv.ParseInt(value, 10, 32)
	if err != nil || n <= 0 || value[0] == '0' {
		return ""
	}
	return value
}

func parseAccount(id string, raw []byte) (string, error) {
	switch id {
	case "cursor":
		var v struct {
			Status                                           string
			IsAuthenticated, HasAccessToken, HasRefreshToken bool
			Message, DpopKeyProtection, DpopKeyProvider      string
			UserInfo                                         struct {
				Email, FirstName, LastName, TeamName, CreatedAt string
				UserID, TeamID                                  json.RawMessage
			}
		}
		if ipc.Decode(raw, &v) != nil {
			return "", identityUnavailable
		}
		if v.Status == "unauthenticated" && !v.IsAuthenticated && !v.HasAccessToken && !v.HasRefreshToken {
			return "", acpLogin
		}
		user := cursorID(v.UserInfo.UserID)
		if v.Status != "authenticated" || !v.IsAuthenticated || !v.HasAccessToken || !v.HasRefreshToken || !providerAddress.MatchString(v.UserInfo.Email) || user == "" {
			return "", identityUnavailable
		}
		// Retain the original team encoding in existing session bindings.
		team := string(v.UserInfo.TeamID)
		if len(team) > 128 || team != "" && cursorID(v.UserInfo.TeamID) == "" {
			return "", identityUnavailable
		}
		return v.UserInfo.Email + "\x00" + user + "\x00" + team, nil

	}
	return "", identityUnavailable
}

// The signed Copilot CLI's SDK speaks Content-Length framed JSON-RPC over
// stdin/stdout. Ask only for its public sign-in status, never token contents.
func copilotStatus(cmd *exec.Cmd) (string, error) {
	const query = `{"jsonrpc":"2.0","id":1,"method":"auth.getStatus","params":{}}`
	cmd.Stdin = strings.NewReader(fmt.Sprintf("Content-Length: %d\r\n\r\n%s", len(query), query))
	data, err := boundedOutput(cmd, 256<<10)
	if err != nil {
		return "", identityUnavailable
	}
	return parseCopilotStatus(data)
}
func parseCopilotStatus(data []byte) (string, error) {
	reader := bufio.NewReader(bytes.NewReader(data))
	line, err := reader.ReadString('\n')
	var size int
	if err != nil {
		return "", identityUnavailable
	}
	if _, err := fmt.Sscanf(line, "Content-Length: %d", &size); err != nil || size <= 0 || size > 65536 {
		return "", identityUnavailable
	}
	if sep, _ := reader.ReadString('\n'); sep != "\r\n" {
		return "", identityUnavailable
	}
	b := make([]byte, size)
	if _, err := io.ReadFull(reader, b); err != nil {
		return "", identityUnavailable
	}
	var reply struct {
		JSONRPC string
		ID      int
		Error   json.RawMessage
		Result  struct {
			IsAuthenticated       *bool
			AuthType, Host, Login string
		}
	}
	if json.Unmarshal(b, &reply) != nil || reply.JSONRPC != "2.0" || reply.ID != 1 || reply.Error != nil || reply.Result.IsAuthenticated == nil {
		return "", identityUnavailable
	}
	v := reply.Result
	if !*v.IsAuthenticated {
		return "", acpLogin
	}
	if v.AuthType != "user" && v.AuthType != "account" || v.Host != "https://github.com" && v.Host != "github.com" || !githubLogin.MatchString(v.Login) {
		return "", identityUnavailable
	}
	return v.Login, nil
}

// scratch makes the folder that a process of the app starts in. No process that was started for
// it may outlive remove.
//
// Long temporary paths make Cursor fall back to a shared /tmp/.cursor
// socket. A private short path keeps its socket inside the sandbox.
func (p providerSpec) scratch(dir string) (path string, remove func(), err error) {
	parent, name := dir, "session-"
	if p.id == "cursor" {
		parent, name = filepath.Split(cursorWork)
	}
	leave := enter(dir)
	if path, err = os.MkdirTemp(parent, name); err != nil {
		leave()
		return "", nil, err
	}
	return path, func() {
		defer leave()
		os.RemoveAll(path)
		if p.id != "cursor" {
			return
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return
		}
		defer root.Close()
		// Cursor marks every folder it trusts. What else it keeps belongs to the session.
		mark := cursorProject(path)
		root.Remove(mark + "/.workspace-trusted")
		root.Remove(mark)
	}, nil
}
