// Package agents runs the selected IDE's own protocol. It never discovers
// services, authenticates a tracker or launches a shell on the IDE's behalf.
package agents

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type App struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Installed bool     `json:"installed"`
	Ready     bool     `json:"ready"`
	Version   string   `json:"version,omitempty"`
	Reason    string   `json:"reason,omitempty"`
	CanSignIn bool     `json:"canSignIn"`
	Models    []string `json:"models,omitempty"`
}

type Question struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Options []string `json:"options"`
}
type Event struct {
	Recipient                                                           string
	Kind, Text, Session                                                 string
	InputTokens, OutputTokens, TotalTokens, ContextWindow, CachedTokens int64
}

type Services interface {
	Call(context.Context, string, json.RawMessage) (string, error)
}
type Request struct {
	Browser                                                         func(context.Context, string, []byte) (string, error)
	current                                                         func() bool
	Agent, Model, Effort, Mode, Directory, Session, Prompt, Profile string
	Directories                                                     []string
	Ask                                                             func(context.Context, []Question) (map[string]string, error)
	Confirm                                                         func(context.Context, string, string, string) bool
	Services                                                        Services
}

var (
	unavailable    = errors.New("This AI app cannot run in the selected workspace. Check AI apps and reconnect.")
	protocolError  = errors.New("The agent session was interrupted. Review its last response before continuing.")
	accountChanged = errors.New("The original AI account is required to resume this conversation.")
	invalid        = errors.New("Check the prompt, AI settings and selected project.")
	signInRequired = errors.New("Connect a signed-in Codex profile in AI apps.")
	modelID        = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{1,160}$`)
	uuid           = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

func profilePath(selected ...string) string {
	if len(selected) > 0 {
		return selected[0]
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return ""
	}
	return filepath.Join(home, ".gaterook", "workspace", "agents", "codex")
}

func existing(p string) bool { _, e := os.Stat(p); return e == nil }

// Native selections are hints for this session only. Discovery never launches
// an app based on a basename. Every execution rechecks the provider signature.
var locations sync.Map

func Locate(ctx context.Context, id, path string) error {
	if !filepath.IsAbs(path) || runtime.GOOS != "darwin" {
		return invalid
	}
	path, e := filepath.EvalSymlinks(path)
	if e != nil {
		return unavailable
	}
	names := map[string]string{"codex": "Codex.app", "cursor": "Cursor.app", "antigravity": "Antigravity.app", "claude-desktop": "Claude.app", "copilot": "copilot"}
	expected, ok := names[id]
	if !ok || filepath.Base(path) != expected && !(id == "codex" && filepath.Base(path) == "codex") {
		return invalid
	}
	if id == "codex" {
		if filepath.Base(path) == expected {
			path = filepath.Join(path, "Contents", "Resources", "codex")
		}
		if _, e = verifyBinary(ctx, []string{path}); e != nil {
			return unavailable
		}
	}
	locations.Store(id, path)
	return nil
}

func verifiedCodex(ctx context.Context) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", unavailable
	}
	home, e := os.UserHomeDir()
	if e != nil {
		return "", unavailable
	}
	if selected, ok := locations.Load("codex"); ok {
		return verifyBinary(ctx, []string{selected.(string)})
	}
	return verifyBinary(ctx, []string{filepath.Join(home, ".local", "bin", "codex"), "/Applications/Codex.app/Contents/Resources/codex"})
}

func verifyBinary(ctx context.Context, paths []string) (string, error) {
	for _, entry := range paths {
		path, err := filepath.EvalSymlinks(entry)
		if err != nil || !filepath.IsAbs(path) {
			continue
		}
		if info, e := os.Stat(path); e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
			continue
		}
		check := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", `-R=anchor apple generic and identifier "codex" and certificate leaf[subject.OU] = "2DC432GLL2"`, path)
		check.Env = []string{"PATH=/usr/bin:/bin"}
		if check.Run() == nil {
			return path, nil
		}
	}
	return "", unavailable
}

func Discover(ctx context.Context, selected ...string) []App {
	home, _ := os.UserHomeDir()
	bin := filepath.Join(home, ".local", "bin")
	blocked := "This app does not have a verified isolated execution channel on this system."
	apps := []App{
		{ID: "codex", Name: "Codex", Installed: existing(filepath.Join(bin, "codex")) || existing("/Applications/Codex.app"), Reason: blocked},
		{ID: "claude-desktop", Name: "Claude Desktop", Installed: existing("/Applications/Claude.app"), Reason: "Claude Desktop requires its own managed session. Claude Code is a different product."},
		{ID: "cursor", Name: "Cursor", Installed: existing("/Applications/Cursor.app"), Reason: blocked},
		{ID: "copilot", Name: "GitHub Copilot", Installed: existing(filepath.Join(bin, "copilot")), Reason: blocked},
		{ID: "antigravity", Name: "Antigravity", Installed: existing("/Applications/Antigravity.app") || existing(filepath.Join(bin, "agy")), Reason: blocked},
	}
	for i := range apps {
		if path, ok := locations.Load(apps[i].ID); ok {
			apps[i].Installed = existing(path.(string))
		}
		if !apps[i].Installed {
			apps[i].Reason = "Install this AI app and search again."
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	exe, err := verifiedCodex(ctx)
	if err != nil {
		return apps
	}
	app := &apps[0]
	app.Installed = true
	profile := profilePath(selected...)
	app.Reason = signInRequired.Error()
	app.CanSignIn = true
	if profile == "" || !existing(filepath.Join(profile, "auth.json")) {
		return apps
	}
	p, err := start(ctx, exe, profile)
	if err != nil {
		app.Reason = err.Error()
		return apps
	}
	defer p.close()
	app.Version = p.version
	if _, err = p.account(); err != nil {
		app.Reason = err.Error()
		return apps
	}
	app.Models, err = p.models()
	if err != nil {
		app.Reason = "The model list could not be refreshed. Check the connection and try again."
		return apps
	}
	app.Ready = true
	app.CanSignIn = false
	app.Reason = ""
	return apps
}

func checkProfile(dir string) error {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || dir == "/" {
		return unavailable
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return unavailable
	}
	canonical, e := filepath.EvalSymlinks(dir)
	st, err := os.Lstat(dir)
	if e != nil || canonical != dir || err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return unavailable
	}
	for _, name := range []string{"config.toml", "hooks.json", "AGENTS.md", "plugins", "rules"} {
		if _, e := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(e) {
			return errors.New("The managed profile has custom configuration. Select a clean profile.")
		}
	}
	if a, err := os.Lstat(filepath.Join(dir, "auth.json")); err == nil && (!a.Mode().IsRegular() || a.Mode().Perm()&0077 != 0) {
		return unavailable
	}
	return nil
}

// SignIn is an explicit native action. The signed CLI owns the browser flow
// and credential file. Neither stdout nor login tokens reach the renderer.
func SignIn(ctx context.Context, id string, selected ...string) error {
	if id != "codex" {
		return unavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	exe, err := verifiedCodex(ctx)
	if err != nil {
		return err
	}
	dir := profilePath(selected...)
	if err = checkProfile(dir); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, exe, "login", "-c", `cli_auth_credentials_store="file"`)
	cmd.Env = []string{"HOME=" + dir, "CODEX_HOME=" + dir, "PATH=/usr/bin:/bin"}
	cmd.Dir = dir
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return errors.New("Sign-in did not complete. Try again in AI apps.")
	}
	return nil
}

func Run(ctx context.Context, req Request, emit func(Event)) error {
	if req.Agent != "codex" {
		return unavailable
	}
	if len(req.Prompt) > 1<<20 || !utf8.ValidString(req.Prompt) || strings.TrimSpace(req.Prompt) == "" || emit == nil {
		return invalid
	}
	if req.Model != "" && !modelID.MatchString(req.Model) {
		return invalid
	}
	switch strings.ToLower(req.Mode) {
	case "", "manual":
		req.Mode = "manual"
	case "auto":
		req.Mode = "auto"
	default:
		return invalid
	}
	switch req.Effort {
	case "", "none", "minimal", "low", "medium", "high", "xhigh":
	default:
		return invalid
	}
	if len(req.Directories) == 0 && req.Directory != "" {
		req.Directories = []string{req.Directory}
	}
	if req.Profile == "" {
		req.Profile = profilePath()
	}
	files, err := openRoots(req)
	if err != nil {
		return err
	}
	defer files.close()
	exe, err := verifiedCodex(ctx)
	if err != nil {
		return err
	}
	auth := filepath.Join(req.Profile, "auth.json")
	before, err := os.Lstat(auth)
	if err != nil || !before.Mode().IsRegular() || !singleLink(before) {
		return signInRequired
	}
	req.current = func() bool {
		now, e := os.Lstat(auth)
		return e == nil && os.SameFile(now, before) && now.ModTime() == before.ModTime() && now.Size() == before.Size() && now.Mode() == before.Mode()
	}
	p, err := start(ctx, exe, req.Profile)
	if err != nil {
		return err
	}
	defer p.close()
	account, err := p.account()
	if err != nil {
		return err
	}
	// Resume handles are internal to the encrypted store. Bind them to the
	// provider's actual user identifier, profile and ordered filesystem grants.
	scope := sha256.Sum256([]byte(strings.Join(append([]string{req.Agent, account, req.Profile}, req.Directories...), "\x00")))
	key := hex.EncodeToString(scope[:]) + ":"
	if req.Session != "" {
		id, ok := strings.CutPrefix(req.Session, key)
		if !ok || !uuid.MatchString(id) {
			return accountChanged
		}
		req.Session = id
	}
	return p.run(ctx, req, files, key, emit)
}
