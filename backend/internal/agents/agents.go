// Package agents runs the selected IDE's own protocol. It never discovers
// services, authenticates a tracker or launches a shell on the IDE's behalf.
package agents

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/disclaim"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

type modelCatalog struct {
	ModelsCheckedAt int64               `json:"modelsCheckedAt,omitempty"`
	ModelLabels     map[string]string   `json:"modelLabels,omitempty"`
	ModelEfforts    map[string][]string `json:"modelEfforts,omitempty"`
	Efforts         []string            `json:"efforts,omitempty"`
	Models          []string            `json:"models,omitempty"`
	// The model that an empty choice stands for, when the app names it.
	DefaultModel string `json:"defaultModel,omitempty"`
	// The models that answer faster on request, and those with a mode above
	// the effort levels: Codex's Ultra, Claude's Ultracode.
	FastModels  []string `json:"fastModels,omitempty"`
	UltraModels []string `json:"ultraModels,omitempty"`
}

type App struct {
	modelCatalog
	RunnerIssue string `json:"runnerIssue,omitempty"`
	// Install is the build of the program that GateRook can download.
	Install   *programs.Download `json:"install,omitempty"`
	Reconnect bool               `json:"reconnect,omitempty"`
	Binding   string             `json:"-"`
	Account   string             `json:"account,omitempty"`
	Desktop   bool               `json:"desktop,omitempty"`
	Runner    string             `json:"runner,omitempty"`
	ID        string             `json:"id"`
	Name      string             `json:"name"`
	Installed bool               `json:"installed"`
	Ready     bool               `json:"ready"`
	Version   string             `json:"version,omitempty"`
	Reason    string             `json:"reason,omitempty"`
	CanSignIn bool               `json:"canSignIn"`
	Connected bool               `json:"connected,omitempty"`
	Local     bool               `json:"local,omitempty"`
	Extra     bool               `json:"extra,omitempty"`
	Alternate *App               `json:"alternate,omitempty"`
	// signedOut tells a CLI without a sign-in from one that could not be asked.
	signedOut bool
	// Identity is the same for every profile that is signed in to the account.
	Identity string `json:"-"`
	// Opened is the session that the choices of models came with. The app keeps a record of it.
	Opened string `json:"-"`
}

// Offers reports whether the app lists a model with these settings. An empty
// model or effort is the app's default.
func (a App) Offers(model, effort string, fast, ultra bool) bool {
	efforts, own := a.ModelEfforts[model]
	if !own {
		efforts = a.Efforts
	}
	named := cmp.Or(model, a.DefaultModel)
	return (model == "" || slices.Contains(a.Models, model)) && (effort == "" || slices.Contains(efforts, effort)) &&
		(!fast || slices.Contains(a.FastModels, named)) && (!ultra || slices.Contains(a.UltraModels, named))
}

type Question struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Options []string `json:"options"`
	// The developer can choose several options. The answer has one on each line.
	Multiple bool `json:"multiple,omitempty"`
	// What the agent says about each option, in the same order.
	Details []string `json:"details,omitempty"`
	// The title of the subagent that asks. Empty for the agent itself.
	By string `json:"by,omitempty"`
	// The agent asks to use these apps of the computer. Only the desktop window takes the
	// answer to it, from a click of the developer.
	Apps   []AppRequest `json:"apps,omitempty"`
	Reason string       `json:"reason,omitempty"`
	// What GateRook itself adds to the question.
	Note string `json:"note,omitempty"`
	// Set in the first question when the agent asks without waiting for the answers. The
	// conversation keeps this text of all the questions if the turn ends before one comes.
	Unanswered string `json:"-"`
}

// Edit is a change to a text file, or a command, that waits for consent. By is the
// title of the subagent that wants it, as in a Question.
type Edit struct {
	By, Title, Before, After string
	// Command is a command of git or gh in place of a change. Whatever the run may do
	// by itself, the developer decides about it. Root is the position of its folder
	// among the ones of the run. Outside of them Title names the folder.
	Command string
	Root    int
	// Outside is true for a folder that the run does not have. Only the developer
	// can admit such a change, whatever the run may do in its own folders.
	Outside bool
}
type Event struct {
	// Session-only guard for desktop actions pending native review.
	Current             func() bool `json:"-"`
	Recipient           string
	Kind, Text, Session string
	// Turn is true when a usage report covers the present turn up to now. Any
	// other report covers the whole conversation.
	Turn bool
	// UsageModel is the model the runner resolved, including a default choice.
	UsageModel string
	// Input includes everything read from and written to the cache.
	InputTokens, OutputTokens, TotalTokens, CachedTokens int64
	// Nil when the agent does not report what it wrote to the cache.
	CacheWrites *int64
	// The part of these totals that subagents used in the present turn, when the
	// agent leaves it out of its next report on the whole conversation.
	Helped Tokens
	// Nil when the agent gives no price.
	Cost *Cost
	// The size of the model's context and the part of it that the last request filled.
	ContextUsed, ContextWindow int64
	// What the account may still use. It belongs to no conversation.
	Limits   Limits
	Plan     []PlanStep
	Step     *Step
	Subagent *Subagent
	// Session-only as well: ends one working subagent by its ID.
	Stop func(id string) error `json:"-"`
}

// Sensible refuses a usage report that no agent can mean.
func (ev Event) Sensible() bool {
	numbers := []int64{ev.InputTokens, ev.OutputTokens, ev.TotalTokens, ev.CachedTokens, ev.ContextUsed, ev.ContextWindow, ev.Helped.Input, ev.Helped.Output, ev.Helped.Total, ev.Helped.Cached}
	for _, writes := range []*int64{ev.CacheWrites, ev.Helped.CacheWrites} {
		if writes != nil {
			numbers = append(numbers, *writes)
		}
	}
	for _, n := range numbers {
		if n < 0 || n > maxTokens {
			return false
		}
	}
	return ev.Cost == nil || ev.Cost.Micros >= 0 && ev.Cost.Micros <= maxDollars*1e6
}

// Step names one thing that an agent did with a tool GateRook runs for it. It
// never carries what the tool returned. Of what the tool was given it carries
// only the start of a command, so that the developer sees what ran.
type Step struct {
	// Kind is read, changed, listed, used or ran.
	Kind string `json:"kind"`
	// Name is a path inside the granted folder, the name of a service tool, or a command.
	Name string `json:"name"`
	// Root is the position of that folder among the granted ones. It is -1 when
	// the name already begins with a folder outside the run.
	Root int `json:"-"`
}

// PlanStep is one line of the list an agent keeps while it works. The state is
// pending, current or done.
type PlanStep struct {
	Text  string `json:"text"`
	State string `json:"state"`
}

// planSteps limits a reported list and translates the state names that the
// supported protocols use.
func planSteps(reported []PlanStep) []PlanStep {
	steps := make([]PlanStep, 0, min(len(reported), 50))
	for _, s := range reported {
		text := strings.TrimSpace(s.Text)
		if text == "" || len(steps) == 50 {
			continue
		}
		if utf8.RuneCountInString(text) > 300 {
			text = string([]rune(text)[:300])
		}
		state := "pending"
		switch s.State {
		case "in_progress", "inProgress":
			state = "current"
		case "completed", "cancelled":
			state = "done"
		}
		steps = append(steps, PlanStep{text, state})
	}
	return steps
}

type Services interface {
	Call(context.Context, string, json.RawMessage) (string, error)
}

// BrowserResult carries a single approved result. A picture of an allowed site or
// app reaches the AI app that the developer allowed. It becomes no workspace event.
type BrowserResult struct {
	Text string
	JPEG string
}

// Picture goes to the agent with the text of a message.
type Picture struct {
	Type string
	Data []byte
}

// maxLine is the longest line that an app may answer. Some repeat the message, and
// its pictures can take 20 MB there.
const maxLine = 32 << 20

type Request struct {
	Binding string
	Browser func(context.Context, string, []byte) (BrowserResult, error)
	Sites   func(context.Context, SiteAction) (BrowserResult, error)
	// Computer carries out actions in the apps that the developer allows, on a computer that
	// can do that.
	Computer                                                  func(context.Context, ComputerAction) (BrowserResult, error)
	current                                                   func() bool
	did                                                       func(Step)
	planned                                                   func([]PlanStep) error
	team                                                      *team
	opened                                                    *openedFolders
	serving                                                   *servers
	Agent, Model, Effort, Directory, Session, Prompt, Profile string
	Directories                                               []string
	Ask                                                       func(context.Context, []Question) (map[string]string, error)
	// Next waits for a message that the developer sends during the turn, and gives its pictures
	// with it. Call it whenever the agent can accept more input, until the turn ends.
	Next    func(context.Context) (string, []Picture, error)
	Threads *Threads
	// Confirm admits every text edit before it is made, and every command of git or
	// gh that does more than read. Without it there are none.
	Confirm func(context.Context, Edit) bool
	// Commands tells whether the developer lets the agent run any command at this
	// moment. Private lists the folders that no command and no file tool may touch,
	// except for those of the run in them.
	Commands func() bool
	Private  []string
	// Given are the folders that the developer has given to GateRook. In the personal folders of
	// their home, a command opens no other ones.
	Given []string
	// Trusted lists the folders outside the run that the developer trusts at
	// this moment. It lists none once the turn is over.
	Trusted  func() []TrustedFolder
	Services Services
	Pictures []Picture
	// Found takes what the agent saw in one check, and answers it. It is nil unless a
	// test of the developer is running.
	Found func(Finding) (string, error)
	// Suggest takes what the agent finds fitting for the developer to do next.
	Suggest func(Next) error
	// Finishes is true when GateRook goes on by itself after the turn, with a test and a merge.
	Finishes bool
	// Release takes the plan of the next release. It is nil unless Assist prepares one.
	Release func(ReleasePlan) error
	// Notice takes what could be better in the project. It is nil unless Assist looks around or
	// tests in this turn.
	Notice func(Idea) (string, error)
	// Memory searches and writes what is known from earlier work, for the task and the project
	// of the run.
	Memory func(context.Context, MemoryAction) (string, error)
	// ReadOnly lets the turn only read, whatever the mode of its run is. It holds where
	// a tool runs, so also for subagents and for a tool that the app still knows.
	ReadOnly bool
	// Fast and Ultra apply to this turn alone, whatever the session used before.
	Fast, Ultra bool
	// Once asks for a single answer. The runner gets no tools, folders or
	// services, and keeps no conversation where it can be told not to.
	Once bool
	// Quick gives that answer with a small model and little thinking. An app that has
	// no small model uses its default, or returns ErrNoSmallModel.
	Quick bool
	// Words gives the text of a single answer in place of Prompt, and its pictures, once
	// the runner is ready to take them. The person can still be writing until then.
	Words func(context.Context) (string, []Picture, error)
}

// offered lists the tools that the turn may call.
func (r Request) offered(folders int) []fields {
	if r.Once {
		return []fields{}
	}
	list := tools(folders, offer{personal: r.Browser != nil, sites: r.Sites != nil, computer: r.Computer != nil,
		commands: r.commands(folders), trusted: r.Trusted != nil, reports: r.Found != nil || r.Agent == "codex",
		plan: r.guided(), next: r.guided(), threads: r.hasThreads(), memory: r.Memory != nil, release: r.Release != nil, ideas: r.Notice != nil})
	if r.asks() {
		list = append(list, askTool())
	}
	return list
}

// commands tells whether the turn has a folder in which a command can run.
func (r Request) commands(folders int) bool {
	return r.Commands != nil && (folders > 0 || r.Trusted != nil)
}

var (
	unavailable    = errors.New("This AI app cannot run in the selected workspace. Check AI apps and reconnect.")
	protocolError  = errors.New("The agent session was interrupted. Review its last response before continuing.")
	accountChanged = errors.New("The original AI account is required to resume this conversation.")
	invalid        = errors.New("Check the prompt, AI settings and selected project.")
	signInRequired = errors.New("Connect a signed-in Codex profile in AI apps.")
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
// an app based on a basename. A runner that changed is not used until its
// provider's signature is checked again.
var locations sync.Map

func Locate(ctx context.Context, id, path string) error {
	if !filepath.IsAbs(path) || runtime.GOOS != "darwin" {
		return invalid
	}
	path, e := filepath.EvalSymlinks(path)
	if e != nil {
		return unavailable
	}
	if id == "claude-desktop" {
		return claudeLocate(ctx, path)
	}
	if p, ok := providers[id]; ok {
		return p.locate(ctx, path)
	}
	if id != "codex" {
		return invalid
	}
	if filepath.Base(path) == "Codex.app" {
		path = filepath.Join(path, "Contents", "Resources", "codex")
	}
	if _, e := verifyBinary(ctx, []string{path}); e != nil {
		return unavailable
	}
	locations.Store(id, path)
	return nil
}

// The lowest Codex that GateRook works with and the team that signs its programs.
const (
	codexVersion = "0.173.0"
	codexTeam    = "2DC432GLL2"
)

func verifiedCodex(ctx context.Context) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", unavailable
	}
	return verifyBinary(ctx, candidates("codex"))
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
		if verifiedCode(ctx, path, "codex", codexTeam) {
			return path, nil
		}
	}
	return "", unavailable
}

func privateProfile(id string, selected ...string) string {
	path := profilePath(selected...)
	if id == "codex" || path == "" {
		return path
	}
	if filepath.Base(path) == "codex" {
		return filepath.Join(filepath.Dir(path), id)
	}
	return filepath.Join(path, id)
}

// All lists the apps in the order of the window.
func All() []string { return []string{"codex", claudeID, "cursor", "copilot", "antigravity"} }

// Name is what the window calls an app.
func Name(id string) string {
	names := map[string]string{"codex": "Codex", claudeID: "Claude Desktop", "cursor": "Cursor", "copilot": "GitHub Copilot", "antigravity": "Antigravity"}
	return cmp.Or(names[id], id)
}

func Supported(id string) bool {
	_, acp := providers[id]
	return acp || id == "codex" || id == claudeID
}

func Discover(ctx context.Context, bindings map[string]string, cache map[string]CachedModels, selected ...string) []App {
	ids := All()
	apps := make([]App, len(ids))
	var work sync.WaitGroup
	for i, id := range ids {
		work.Go(func() { apps[i] = DiscoverApp(ctx, id, bindings[id], cache[id], selected...) })
	}
	work.Wait()
	return apps
}

func InspectApp(ctx context.Context, id string, selected ...string) App {
	return inspectWithModels(ctx, id, CachedModels{}, selected...).withOffer(ctx)
}

// InspectAccount verifies the account of an app like InspectApp. What the models of that account can do comes from
// cache while it is fresh, so nobody waits for the provider to send the same list again.
func InspectAccount(ctx context.Context, id string, cache CachedModels, selected ...string) App {
	return inspectWithModels(ctx, id, cache, selected...)
}

func inspectWithModels(ctx context.Context, id string, cache CachedModels, selected ...string) App {
	app := inspectApp(ctx, id, cache, selected...)
	if app.Ready && len(app.Models) > 0 && app.ModelsCheckedAt == 0 {
		app.ModelsCheckedAt = time.Now().UnixMilli()
	}
	return app.withProfile(privateProfile(id, selected...))
}

func (app App) withProfile(dir string) App {
	app.Local = usesCLIAccount(dir)
	app.Extra = usesExtraProfile(dir)
	if app.Local {
		// GateRook never starts a browser sign-in for the CLI's own account.
		app.signedOut, app.CanSignIn = app.CanSignIn, false
	}
	return app
}

func inspectApp(ctx context.Context, id string, cache CachedModels, selected ...string) App {
	if p, ok := providers[id]; ok {
		app, _ := p.discover(ctx, privateProfile(id, selected...))
		return app
	}
	ctx, cancel := context.WithTimeout(ctx, 16*time.Second)
	defer cancel()
	if id == "claude-desktop" {
		return claudeDiscover(ctx, privateProfile(id, selected...), cache)
	}
	if id != "codex" {
		return App{Reason: unavailable.Error()}
	}
	profile := profilePath(selected...)
	app := App{ID: "codex", Name: "Codex", Runner: "Codex app-server", Reason: "Install a signed Codex CLI or application and search again."}
	// Keep account discovery bounded independently of the browser login deadline.
	ctx, cancel = context.WithTimeout(ctx, 9*time.Second)
	defer cancel()
	exe, err := verifiedCodex(ctx)
	if err != nil {
		return app
	}
	app.Installed = true
	return inspectCodexProfile(ctx, app, exe, profile, cache)
}

func inspectCodexProfile(ctx context.Context, app App, exe, profile string, cache CachedModels) App {
	// CanSignIn authorizes a browser login, so a failed probe must not set it.
	app.Reason = unavailable.Error()
	if !filepath.IsAbs(profile) || ctx.Err() != nil {
		return app
	}
	_, _, err := codexCredential(profile)
	if os.IsNotExist(err) {
		app.CanSignIn = true
		app.Reason = signInRequired.Error()
		return app
	}
	if err != nil {
		return app
	}
	p, err := start(ctx, exe, profile)
	if err != nil {
		if app.Reason = err.Error(); err == otherCodex || err == noToolHost {
			app.RunnerIssue = "protocol"
		}
		return app
	}
	defer p.close()
	return inspectCodexSession(app, profile, p, cache)
}

func inspectCodexSession(app App, profile string, p *session, cache CachedModels) App {
	app.Version = p.version
	account, err := p.account()
	if err != nil {
		app.CanSignIn = errors.Is(err, signInRequired)
		app.Reason = err.Error()
		return app
	}
	app.Binding, app.Identity = sessionKey(Request{Agent: "codex", Profile: profile}, account), identity("codex", account)
	if !cache.attach(&app) {
		if err = p.models(&app); err != nil {
			app.Binding = ""
			app.Reason = "The model list could not be refreshed. Check the connection and try again."
			return app
		}
		app.Efforts = []string{"low", "medium", "high", "xhigh"}
	}
	app.Account = strings.Split(account, "\x00")[1]
	if !providerAddress.MatchString(app.Account) {
		digest := strings.TrimPrefix(strings.TrimPrefix(app.Binding, localBinding), extraBinding)
		app.Account = "member-" + digest[:12]
	}
	app.Ready = true
	app.CanSignIn = false
	app.Reason = ""
	return app
}

const antigravityAuth = ".gemini/antigravity-cli/antigravity-oauth-token"

func codexCredential(dir string) (string, os.FileInfo, error) {
	path := filepath.Join(dir, "auth.json")
	if usesCLIAccount(dir) {
		if filepath.Base(dir) != "codex" {
			return "", nil, unavailable
		}
		var err error
		path, err = localAuth(dir, "codex")
		if err != nil {
			return "", nil, err
		}
	}
	st, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return "", nil, os.ErrNotExist
	}
	if err != nil || !st.Mode().IsRegular() || !singleLink(st) || st.Mode().Perm()&0077 != 0 {
		return "", nil, unavailable
	}
	return path, st, nil
}

func watchCodexCredential(dir string) (func() bool, error) {
	auth, before, err := codexCredential(dir)
	if err != nil {
		return nil, signInRequired
	}
	return func() bool {
		// Check the provider-owned file itself, including after a CLI
		// sign-out or atomic credential rotation behind the same link.
		if usesCLIAccount(dir) {
			if target, err := os.Readlink(filepath.Join(dir, "auth.json")); err != nil || target != auth {
				return false
			}
		}
		current, now, err := codexCredential(dir)
		return err == nil && current == auth && os.SameFile(now, before) && now.ModTime() == before.ModTime() && now.Size() == before.Size() && now.Mode() == before.Mode()
	}, nil
}

func checkProfile(dir string) error {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || dir == "/" {
		return unavailable
	}
	id := filepath.Base(dir)
	if usesCLIAccount(dir) && (id == "codex" || id == "antigravity") {
		if _, err := localAuth(dir, id); err != nil {
			return unavailable
		}
	} else if err := os.MkdirAll(dir, 0700); err != nil {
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
	if usesCLIAccount(dir) && id == "codex" {
		return nil // The exact external credential and the link were verified above.
	}
	if a, err := os.Lstat(filepath.Join(dir, "auth.json")); !os.IsNotExist(err) && (err != nil || !a.Mode().IsRegular() || !singleLink(a) || a.Mode().Perm()&0077 != 0) {
		return unavailable
	}
	return nil
}

// ErrSignInStale requires reviewing an account that became available after discovery.
var ErrSignInStale = errors.New("Review the current account before connecting.")

// SignIn is an explicit native action. The signed CLI owns the browser flow
// and credential file. Neither stdout nor login tokens reach the renderer.
func SignIn(ctx context.Context, id string, selected ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	err := signIn(ctx, id, selected...)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

func signIn(ctx context.Context, id string, selected ...string) error {
	if usesCLIAccount(privateProfile(id, selected...)) {
		return unavailable
	}
	if p, ok := providers[id]; ok {
		return p.signIn(ctx, privateProfile(id, selected...))
	}
	target := InspectApp(ctx, id, selected...)
	if target.Ready {
		return ErrSignInStale
	}
	if target.ID != id || !target.CanSignIn {
		return unavailable
	}
	if id == "claude-desktop" {
		return claudeSignIn(ctx, privateProfile(id, selected...))
	}
	if id != "codex" {
		return unavailable
	}
	exe, err := verifiedCodex(ctx)
	if err != nil {
		return err
	}
	dir := profilePath(selected...)
	if err = checkProfile(dir); err != nil {
		return err
	}
	cmd := disclaim.Command(ctx, exe, "login", "-c", `cli_auth_credentials_store="file"`)
	cmd.Env = []string{"HOME=" + dir, "CODEX_HOME=" + dir, "PATH=/usr/bin:/bin"}
	cmd.Dir = dir
	return runBrowserLogin(ctx, cmd)
}

func validPrompt(text string) bool {
	return len(text) <= 1<<20 && utf8.ValidString(text) && strings.TrimSpace(text) != ""
}

func Run(ctx context.Context, req Request, emit func(Event)) error {
	if _, ok := providers[req.Agent]; !ok && req.Agent != "claude-desktop" && req.Agent != "codex" || req.Agent != "codex" && req.Binding == "" {
		return unavailable
	}
	if req.Words == nil && !validPrompt(req.Prompt) || req.Words != nil && (!req.Once || req.Prompt != "" || len(req.Pictures) != 0) || emit == nil {
		return invalid
	}
	if req.Quick && (!req.Once || req.Model != "" || req.Effort != "" || req.Fast || req.Ultra) {
		return invalid
	}
	if req.Model != "" && !validModel(req.Agent, req.Model) {
		return invalid
	}
	if req.Once && (req.Session != "" || req.Directory != "" || len(req.Directories) != 0 || req.Services != nil || req.Browser != nil || req.Sites != nil || req.Computer != nil || req.Trusted != nil || req.Found != nil || req.Threads != nil) {
		return invalid
	}
	if req.Effort != "" && !validEffort(req.Effort) || (req.Fast || req.Ultra) && req.Agent != "codex" && req.Agent != claudeID {
		return invalid
	}
	req.did = func(s Step) { emit(Event{Kind: "step", Step: &s}) }
	emit, req.planned = onePlan(emit)
	req.team = newTeam(emit)
	req.opened = new(openedFolders)
	defer req.opened.close()
	req.serving = new(servers)
	defer req.serving.close()
	if len(req.Directories) == 0 && req.Directory != "" {
		req.Directories = []string{req.Directory}
	}
	if req.Profile == "" || filepath.Base(req.Profile) == "codex" {
		req.Profile = privateProfile(req.Agent, req.Profile)
	}
	if req.Profile == "" {
		req.Profile = privateProfile(req.Agent)
	}
	if req.Agent == "claude-desktop" {
		return claudeRun(ctx, req, emit)
	}
	if p, ok := providers[req.Agent]; ok {
		return p.run(ctx, req, emit)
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
	req.current, err = watchCodexCredential(req.Profile)
	if err != nil {
		return err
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
	if !req.current() || req.Binding == "" || req.Binding != sessionKey(Request{Agent: req.Agent, Profile: req.Profile}, account) {
		return accountChanged
	}
	key := sessionKey(req, account)
	if req.Session != "" {
		id, ok := strings.CutPrefix(req.Session, key)
		if !ok || !uuid.MatchString(id) {
			return accountChanged
		}
		req.Session = id
	}
	return p.run(ctx, req, files, key, emit)
}
