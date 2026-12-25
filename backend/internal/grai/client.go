// Package grai is the workspace's service client. The hub remains the sole
// owner of connection settings, approvals, policy, credentials and execution.
package grai

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/appversion"
	"github.com/gaterook/gaterook/backend/internal/disclaim"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

type Status struct {
	State   string `json:"state"`
	Version string `json:"version,omitempty"`
	Count   int    `json:"count"`
	Message string `json:"message"`
}

// The oldest GRAI that the workspace can use: the first release with the
// embedded console. Every later release is accepted. What it supports comes
// from the capabilities that it reports, never from its version number.
const minimum = "0.7.2"
const protocol = "2025-11-25"

var (
	denied      = errors.New("This GRAI service or tool is no longer available. Refresh discovery.")
	unavailable = errors.New("GRAI is unavailable. Open GRAI and retry discovery.")
	uncertain   = errors.New("The service outcome is unknown. Check GRAI activity before any further request. Do not retry.")
)

type dict = map[string]any

// Probe reads the status of an existing connection. It installs, starts and
// registers nothing.
func Probe(ctx context.Context) Status { return status(ctx, "") }

// Connect is for the trusted application alone. It installs a missing GRAI,
// updates one below the minimum, starts it and registers the workspace once.
// It reports a download, which can take a while.
func Connect(ctx context.Context, profile string, report func(Status)) Status {
	s := status(ctx, profile)
	step := ""
	switch s.State {
	case "missing":
		step = "Installing GRAI…"
	case "outdated":
		step = "Updating GRAI…"
	default:
		return s
	}
	report(Status{State: "checking", Version: s.Version, Message: step})
	if err := install(ctx, profile); err != nil {
		s.Message = err.Error()
		return s
	}
	return status(ctx, profile)
}

func status(ctx context.Context, profile string) Status {
	// GRAI gives a new daemon 20 seconds to answer.
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	p, state := open(ctx, profile != "", profile)
	if p == nil {
		return state
	}
	defer p.close()
	list, err := inventory(p.call)
	if err != nil {
		return Status{State: "unavailable", Version: p.version, Message: unavailable.Error()}
	}
	return Status{State: "ready", Version: p.version, Count: len(list), Message: "Enabled services are available through GRAI on default."}
}

// cli prepares a call of GRAI. Its daemon goes on after GateRook and starts MCP servers
// of others, so none of them gets the permissions that macOS gave GateRook.
func cli(ctx context.Context, exe, home string, args ...string) *exec.Cmd {
	c := disclaim.Command(ctx, exe, args...)
	c.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin"}
	c.Dir = home
	c.WaitDelay = time.Second
	return c
}

func readCLI(cmd *exec.Cmd, v any) bool {
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return false
	}
	b, err := io.ReadAll(io.LimitReader(out, 1<<20))
	out.Close()
	return cmd.Wait() == nil && err == nil && len(b) < 1<<20 && json.Unmarshal(b, v) == nil
}

type grant struct{ ID, GrantID, Name, Endpoint, EndpointID, Status, RevokedAt string }

func authorized(grants []grant) bool {
	active := false
	for _, g := range grants {
		if !strings.EqualFold(g.Name, "gaterook") || g.EndpointID != "ep_default" {
			continue
		}
		if g.Status != "active" || g.RevokedAt != "" || g.Endpoint != "default" {
			return false
		}
		active = true
	}
	return active
}

type cliVersion struct {
	Version         string
	ExtraUpdateKeys bool
	GateRookImport  string
}

// A transition build with the protected import is as good as a later release.
func (v cliVersion) outdated() bool {
	return older(v.Version, minimum) && !v.supportsImport()
}

func (v cliVersion) supportsImport() bool {
	return !v.ExtraUpdateKeys && v.GateRookImport == upgrade.Revision
}

var releaseNumber = regexp.MustCompile(`^([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})(?:[-+][0-9A-Za-z.+-]+)?$`)

// older compares release numbers. A local build counts as the release that it
// is based on. Anything else counts as older than every release.
func older(v, than string) bool {
	a, b := releaseNumber.FindStringSubmatch(v), releaseNumber.FindStringSubmatch(than)
	if a == nil || b == nil {
		return a == nil
	}
	for i := 1; i < 4; i++ {
		x, _ := strconv.Atoi(a[i])
		y, _ := strconv.Atoi(b[i])
		if x != y {
			return x < y
		}
	}
	return false
}

// SupportsImport reports whether GRAI understands the protected collection.
// Check before opening the legacy vault. Never start a daemon here.
func SupportsImport(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	_, _, info, state := inspectCLI(ctx)
	return state.State == "" && info.supportsImport()
}

// command is the place where GRAI's own installers put the CLI.
func command(home string) string { return filepath.Join(home, ".local", "bin", "grai") }

func inspectCLI(ctx context.Context) (string, string, cliVersion, Status) {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", "", cliVersion{}, Status{State: "unavailable", Message: unavailable.Error()}
	}
	exe := command(home)
	if absent(exe) {
		return "", "", cliVersion{}, Status{State: "missing", Message: "GRAI is not installed."}
	}
	if !verified(ctx, exe) {
		return "", "", cliVersion{}, Status{State: "unverified", Message: "GateRook could not verify the GRAI CLI in ~/.local/bin. Delete that file, then retry to install the signed release."}
	}
	var info cliVersion
	if !readCLI(cli(ctx, exe, home, "version", "--json"), &info) || info.ExtraUpdateKeys {
		return "", "", cliVersion{}, Status{State: "unverified", Message: "GateRook cannot use this GRAI build. Install a signed release and retry."}
	}
	if info.outdated() {
		return "", "", info, Status{State: "outdated", Version: info.Version, Message: "GRAI " + info.Version + " is too old. GateRook needs " + minimum + " or later."}
	}
	return exe, home, info, Status{}
}

// A service transfer drains startup before requesting GRAI's writer. Any
// other client on this machine is still governed by GRAI's engine lock.
var startup sync.RWMutex

func PauseStartup(ctx context.Context) (func(), bool) {
	deadline, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for deadline.Err() == nil {
		if startup.TryLock() {
			return startup.Unlock, true
		}
		select {
		case <-deadline.Done():
			return nil, false
		case <-time.After(50 * time.Millisecond):
		}
	}
	return nil, false
}

func installation(ctx context.Context, profile string, connect bool) (string, string, daemonInfo, string, Status) {
	if !startup.TryRLock() {
		return "", "", daemonInfo{}, "", Status{State: "offline", Message: "GRAI is transferring services. Discovery will resume automatically."}
	}
	defer startup.RUnlock()
	exe, home, info, state := inspectCLI(ctx)
	if state.State != "" {
		return "", "", daemonInfo{}, "", state
	}
	meta, vaultID, state := localDaemon(ctx, exe, home, profile, info.Version, connect)
	return exe, home, meta, vaultID, state
}

func open(ctx context.Context, connect bool, profile string) (*peer, Status) {
	exe, home, meta, vaultID, state := installation(ctx, profile, connect)
	if state.State != "" {
		return nil, state
	}
	offline := Status{State: "offline", Version: meta.Version, Message: offlineMessage}
	authorization := Status{State: "authorization", Version: meta.Version, Message: "Check GateRook access and the default endpoint in GRAI. Restore revoked access there."}
	check := func(first bool) bool {
		var grants []grant
		if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) {
			return false
		}
		live, ok := validMetadata(filepath.Join(home, ".grai", "run"))
		return ok && live == meta && registrationAllowed(profile, filepath.Join(home, ".grai"), vaultID, grants, first)
	}
	if connect {
		forgetReplaced(profile, vaultID)
	}
	// On first contact check the endpoint before reserving registration.
	// This local catalog lookup verifies enablement without calling a service
	// or creating a client grant. No catalog data leaves the CLI.
	if connect && absent(registration(profile)) && cli(ctx, exe, home, "tools", "find", "--endpoint", "default", "--connection", "gaterook.endpoint.check", "--json").Run() != nil {
		return nil, authorization
	}
	if !check(connect) {
		return nil, authorization
	}
	cmd := cli(ctx, exe, home, "mcp", "--client", "gaterook", "--endpoint", "default")
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, offline
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		in.Close()
		return nil, offline
	}
	p := &peer{cmd: cmd, in: in, out: bufio.NewScanner(out), version: meta.Version}
	p.out.Buffer(make([]byte, 4096), 8<<20)
	var result struct {
		ProtocolVersion string
		ServerInfo      struct{ Name, Version string }
	}
	if err := p.rpc("initialize", dict{"protocolVersion": protocol, "clientInfo": dict{"name": "gaterook", "version": appversion.Version}, "capabilities": dict{}}, &result); err != nil || result.ProtocolVersion != protocol || result.ServerInfo.Name != "grai" || result.ServerInfo.Version != meta.Version || p.rpc("notifications/initialized", dict{}, nil) != nil {
		p.close()
		return nil, offline
	}
	if !check(false) {
		p.close()
		return nil, authorization
	}
	return p, Status{}
}

func verified(ctx context.Context, path string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || actual != path {
		return false
	}
	for d := path; d != "/"; d = filepath.Dir(d) {
		st, err := os.Lstat(d)
		if err != nil || !trustedOwner(st) || st.Mode().Perm()&0022 != 0 || (d == path && !st.Mode().IsRegular()) {
			return false
		}
	}
	check := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", `-R=anchor apple generic and identifier "com.gaterook.grai" and certificate leaf[subject.OU] = "3TQQT549QW"`, path)
	check.Env = []string{"PATH=/usr/bin:/bin"}
	return check.Run() == nil
}

type peer struct {
	cmd     *exec.Cmd
	in      io.WriteCloser
	out     *bufio.Scanner
	id      int
	version string
}

func (p *peer) close() {
	p.in.Close()
	p.cmd.Process.Kill()
	p.cmd.Wait()
}
func (p *peer) rpc(method string, params dict, result any) error {
	msg := dict{"jsonrpc": "2.0", "method": method, "params": params}
	if result != nil {
		p.id++
		msg["id"] = p.id
	}
	if err := json.NewEncoder(p.in).Encode(msg); err != nil {
		return unavailable
	}
	if result == nil {
		return nil
	}
	for p.out.Scan() {
		var r struct {
			JSONRPC, Method string
			ID              *int
			Result, Error   json.RawMessage
		}
		if json.Unmarshal(p.out.Bytes(), &r) != nil || r.JSONRPC != "2.0" {
			return unavailable
		}
		if r.ID == nil && strings.HasPrefix(r.Method, "notifications/") {
			continue
		}
		if r.ID == nil || *r.ID != p.id || r.Error != nil || json.Unmarshal(r.Result, result) != nil {
			return unavailable
		}
		return nil
	}
	return unavailable
}

type invoke func(string, dict) (json.RawMessage, error)

func (p *peer) call(tool string, args dict) (json.RawMessage, error) {
	var r struct {
		IsError           bool
		StructuredContent json.RawMessage
		Content           []struct{ Type, Text string }
	}
	if p.rpc("tools/call", dict{"name": tool, "arguments": args}, &r) != nil {
		return nil, unavailable
	}
	if r.IsError {
		return nil, denied
	}
	if len(r.StructuredContent) > 0 {
		return r.StructuredContent, nil
	}
	var text []string
	for _, c := range r.Content {
		if c.Type == "text" {
			text = append(text, c.Text)
		}
	}
	if len(text) == 0 {
		return nil, unavailable
	}
	return json.Marshal(text)
}

// find_tools is the authorized projection. list_connections also returns
// disabled records and host details and must not be sent to agents.
type connection struct {
	ID          string `json:"connectionId"`
	Name        string `json:"connectionName"`
	Type        string `json:"connectorType"`
	Environment string `json:"env"`
	Endpoint    string `json:"endpointSlug"`
}

func inventory(call invoke) ([]connection, error) {
	var list = []connection{}
	seen := map[string]connection{}
	for offset := 0; offset < 100000; {
		raw, err := call("find_tools", dict{"offset": offset, "limit": 20})
		var page struct {
			Tools      []connection
			NextOffset *int
			Total      int
		}
		if err != nil || json.Unmarshal(raw, &page) != nil || page.Tools == nil {
			return nil, unavailable
		}
		for _, c := range page.Tools {
			if c.ID == "" || c.Name == "" || c.Endpoint != "default" {
				return nil, denied
			}
			if old, ok := seen[c.ID]; ok {
				if old != c {
					return nil, denied
				}
				continue
			}
			seen[c.ID] = c
			list = append(list, c)
		}
		offset += len(page.Tools)
		if page.NextOffset == nil && offset == page.Total {
			return list, nil
		}
		if len(page.Tools) == 0 || page.NextOffset == nil || *page.NextOffset != offset {
			return nil, unavailable
		}
	}
	return nil, unavailable
}

// binding is the tool of a connection as GRAI described it for one call.
type binding struct {
	ID, Tool          string
	Name, Environment string
	Mutates           bool `json:",omitempty"`
	// Of the whole description but the rule, so any change of it counts.
	Digest string
	// Rule says whether a call of the tool waits for the developer.
	Rule string
}

// same tells whether GRAI still describes the same tool of the same connection. The
// developer can change its rule while a request waits, which changes nothing for the
// request.
func (b binding) same(other binding) bool {
	b.Rule = other.Rule
	return b == other
}

func identity(call invoke, id, tool string) (binding, error) {
	raw, err := call("find_tools", dict{"connection": id, "names": []string{tool}})
	var page struct {
		Tools []json.RawMessage
		Total int
	}
	if err != nil || json.Unmarshal(raw, &page) != nil || len(page.Tools) != 1 || page.Total != 1 {
		return binding{}, denied
	}
	var t struct {
		ConnectionID, ToolName, EndpointSlug, Mode string
		ConnectionName, Env, Nature                string
		InputSchema                                json.RawMessage
	}
	if json.Unmarshal(page.Tools[0], &t) != nil || t.ConnectionID != id || id == "" || tool == "" || t.ToolName != tool || t.EndpointSlug != "default" || t.Mode == "" || strings.EqualFold(t.Mode, "off") || len(t.InputSchema) == 0 {
		return binding{}, denied
	}
	rest, rule := map[string]json.RawMessage{}, ""
	if json.Unmarshal(page.Tools[0], &rest) != nil {
		return binding{}, denied
	}
	for _, field := range []string{"mode", "requiresApproval", "tempBypassUntil"} {
		rule += string(rest[field]) + ";"
		delete(rest, field)
	}
	description, err := json.Marshal(rest)
	if err != nil {
		return binding{}, denied
	}
	return binding{
		ID: id, Tool: tool,
		Name: t.ConnectionName, Environment: t.Env, Mutates: strings.EqualFold(t.Nature, "mutation"),
		Digest: digest(description), Rule: rule,
	}, nil
}

// Client belongs to a single managed turn. Only handles issued to this
// recipient can be inspected. There are no grant, approval or admin methods.
// The agent and its subagents call services at the same time.
type Client struct {
	Profile string
	// Environments names those whose connections the agent may call. Without any it may
	// call each connection that GRAI offers.
	Environments []string
	// Held gets a request that a call has just met, once GRAI confirmed it.
	Held func(Request)
	// Heard gets the state of a request that the agent has just read.
	Heard   func(handle, state string)
	mu      sync.Mutex // guards pending
	pending map[string]binding
}

// Resume lets this turn inspect a request that an earlier turn of its run met.
func (c *Client) Resume(r Request) { c.know(r.Handle, r.Source) }

func (c *Client) know(handle string, source binding) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil {
		c.pending = map[string]binding{}
	}
	c.pending[handle] = source
}

func (c *Client) Call(ctx context.Context, name string, raw json.RawMessage) (string, error) {
	var envelope json.RawMessage
	if ipc.Decode(raw, &envelope) != nil || len(raw) > 256<<10 || len(raw) == 0 || raw[0] != '{' {
		return "", denied
	}
	args := dict{}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&args) != nil || !json.Valid(raw) {
		return "", denied
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	p, s := open(ctx, false, c.Profile)
	if p == nil {
		return "", errors.New(s.Message)
	}
	defer p.close()
	return c.dispatch(ctx, p.call, name, args)
}

func (c *Client) dispatch(ctx context.Context, call invoke, name string, args dict) (string, error) {
	if ctx.Err() != nil {
		return "", denied
	}
	switch name {
	case "list_connections":
		list, err := inventory(call)
		if err != nil || ctx.Err() != nil {
			return "", unavailable
		}
		b, _ := json.Marshal(list)
		return string(b), nil
	case "find_tools":
		data, err := call(name, args)
		if err != nil || ctx.Err() != nil {
			return "", denied
		}
		return string(data), nil
	case "call_read_tool", "call_tool", "approval_status", "approval_card":
	default:
		return "", denied
	}
	var before binding
	var err error
	if name == "approval_status" || name == "approval_card" {
		handle, _ := args["handle"].(string)
		c.mu.Lock()
		b, ok := c.pending[handle]
		c.mu.Unlock()
		if !ok {
			return "", denied
		}
		// GRAI can have been started again since then. Each connection to it proves that
		// it is the same one, with the same record.
		before, err = identity(call, b.ID, b.Tool)
		if err != nil || !before.same(b) {
			return "", denied
		}
		wait := 0
		if n, ok := args["wait_seconds"].(json.Number); ok && name == "approval_status" {
			seconds, _ := n.Int64()
			wait = int(max(0, min(seconds, statusWait)))
		}
		if args = (dict{"handle": handle}); wait > 0 {
			args["wait_seconds"] = wait
		}
	} else {
		id, _ := args["connection"].(string)
		tool, _ := args["tool"].(string)
		payload, ok := args["arguments"].(map[string]any)
		if !ok {
			return "", denied
		}
		before, err = identity(call, id, tool)
		if err != nil {
			return "", err
		}
		// A connection without a known environment is none of them.
		if len(c.Environments) > 0 && !slices.Contains(c.Environments, strings.ToLower(before.Environment)) {
			return "", errors.New("This turn uses only connections that GRAI marks as " + strings.Join(c.Environments, " or ") + ". Nothing ran.")
		}
		args = dict{"connection": id, "tool": tool, "arguments": payload}
	}
	if ctx.Err() != nil {
		return "", denied
	}
	data, err := call(name, args)
	if err != nil || ctx.Err() != nil {
		if name == "call_tool" {
			return "", uncertain
		}
		return "", denied
	}
	after, err := identity(call, before.ID, before.Tool)
	reads := name == "approval_status" || name == "approval_card"
	if err != nil || before != after && !(reads && before.same(after)) || ctx.Err() != nil {
		return "", uncertain
	}
	switch name {
	case "call_tool":
		var result struct{ Status, Handle, Reason string }
		if json.Unmarshal(data, &result) != nil || result.Status != "pending_approval" || result.Handle == "" {
			break
		}
		c.know(result.Handle, before)
		if c.Held == nil {
			break
		}
		if r, ok := described(call, result.Handle, result.Reason, before, time.Now()); ok {
			c.Held(r)
		}
	case "approval_status":
		handle := args["handle"].(string)
		if state := stateOf(data, handle); state != "" && c.Heard != nil {
			c.Heard(handle, state)
		}
	}
	return string(data), nil
}
