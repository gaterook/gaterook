// Package grai is the workspace's service client. The hub remains the sole
// owner of connection settings, approvals, policy, credentials and execution.
package grai

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/appversion"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

type Status struct {
	State   string `json:"state"`
	Version string `json:"version,omitempty"`
	Count   int    `json:"count"`
	Message string `json:"message"`
}

const version = "0.7.1"
const protocol = "2025-11-25"

var (
	denied      = errors.New("This GRAI service or tool is no longer available. Refresh discovery.")
	unavailable = errors.New("GRAI is unavailable. Open GRAI and retry discovery.")
	uncertain   = errors.New("The service outcome is unknown. Check GRAI activity before any further request. Do not retry.")
)

type dict = map[string]any

// Only the trusted application probe may attempt first registration.
// A probe without a workspace profile stays read-only.
func Probe(ctx context.Context, profile ...string) Status {
	dir := location(profile)
	return status(ctx, dir != "", dir)
}
func location(selected []string) string {
	if len(selected) == 1 {
		return selected[0]
	}
	return ""
}

// Open delegates the browser sign-in to GRAI. CLI output (which may carry
// a one-time link) is intentionally discarded even on failure.
func Open(ctx context.Context, profile ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	exe, home, _, _, state := installation(ctx, location(profile), false)
	if state.State != "" {
		return errors.New(state.Message)
	}
	if err := cli(ctx, exe, home, "open", "console").Run(); err != nil {
		return unavailable
	}
	return nil
}

func status(ctx context.Context, connect bool, profile string) Status {
	if profile != "" {
		if err := ensure(ctx, profile); err != nil {
			return Status{State: "missing", Message: err.Error()}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	p, state := open(ctx, connect, profile)
	if p == nil {
		return state
	}
	defer p.close()
	list, err := inventory(p.call)
	if err != nil {
		return Status{State: "unavailable", Version: version, Message: unavailable.Error()}
	}
	return Status{State: "ready", Version: version, Count: len(list), Message: "Enabled services are available through GRAI on default."}
}

func cli(ctx context.Context, exe, home string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, exe, args...)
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
	ProtocolVersion int
	ExtraUpdateKeys bool
	GateRookImport  string
}

func (v cliVersion) supportsImport() bool {
	return v.Version == version && v.ProtocolVersion == 1 && !v.ExtraUpdateKeys && v.GateRookImport == upgrade.Revision
}

// A matching version alone does not prove that GRAI understands the protected
// collection. Check before opening the legacy vault. Never start a daemon here.
func SupportsImport(ctx context.Context, profile string) bool {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	_, _, info, state := inspectCLI(ctx, profile)
	return state.State == "" && info.supportsImport()
}

func inspectCLI(ctx context.Context, profile string) (string, string, cliVersion, Status) {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", "", cliVersion{}, Status{State: "unavailable", Message: unavailable.Error()}
	}
	exe := filepath.Join(home, ".local", "bin", "grai")
	if _, err := os.Lstat(exe); os.IsNotExist(err) {
		exe = privateCLI(profile)
		pin, ok := installPin()
		if !ok || exe == "" || !matches(exe, pin) {
			return "", "", cliVersion{}, Status{State: "missing", Message: "Install the signed GRAI CLI or retry setup."}
		}
	}
	if !verified(ctx, exe) {
		return "", "", cliVersion{}, Status{State: "unverified", Message: "The GRAI CLI identity could not be verified. Install the signed release."}
	}
	var info cliVersion
	if !readCLI(cli(ctx, exe, home, "version", "--json"), &info) || info.Version != version || info.ProtocolVersion != 1 || info.ExtraUpdateKeys {
		return "", "", cliVersion{}, Status{State: "incompatible", Message: "Use the supported GRAI release " + version + "."}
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

func installation(ctx context.Context, profile string, connect bool) (string, string, string, string, Status) {
	if !startup.TryRLock() {
		return "", "", "", "", Status{State: "offline", Version: version, Message: "GRAI is transferring services. Discovery will resume automatically."}
	}
	defer startup.RUnlock()
	exe, home, _, state := inspectCLI(ctx, profile)
	if state.State != "" {
		return "", "", "", "", state
	}
	instance, vaultID, state := localDaemon(ctx, exe, home, profile, connect)
	return exe, home, instance, vaultID, state
}

func open(ctx context.Context, connect bool, profile string) (*peer, Status) {
	exe, home, instance, vaultID, state := installation(ctx, profile, connect)
	if state.State != "" {
		return nil, state
	}
	offline := Status{State: "offline", Version: version, Message: "Start the matching GRAI daemon and retry."}
	authorization := Status{State: "authorization", Version: version, Message: "Check GateRook access and the default endpoint in GRAI. Restore revoked access there."}
	check := func(first bool) bool {
		var grants []grant
		if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) {
			return false
		}
		meta, ok := validMetadata(filepath.Join(home, ".grai", "run"))
		return ok && meta.Instance == instance && registrationAllowed(profile, filepath.Join(home, ".grai"), vaultID, grants, first)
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
	p := &peer{cmd: cmd, in: in, out: bufio.NewScanner(out), instance: instance}
	p.out.Buffer(make([]byte, 4096), 8<<20)
	var result struct {
		ProtocolVersion string
		ServerInfo      struct{ Name, Version string }
	}
	if err := p.rpc("initialize", dict{"protocolVersion": protocol, "clientInfo": dict{"name": "gaterook", "version": appversion.Version}, "capabilities": dict{}}, &result); err != nil || result.ProtocolVersion != protocol || result.ServerInfo.Name != "grai" || result.ServerInfo.Version != version || p.rpc("notifications/initialized", dict{}, nil) != nil {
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
	cmd      *exec.Cmd
	in       io.WriteCloser
	out      *bufio.Scanner
	id       int
	instance string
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
// disabled records and host details on 0.7.1 and must not be sent to agents.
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

type binding struct {
	ID, Tool, Instance string
	Digest             [32]byte
}

func identity(call invoke, id, tool, instance string) (binding, error) {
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
		InputSchema                                json.RawMessage
	}
	if json.Unmarshal(page.Tools[0], &t) != nil || t.ConnectionID != id || id == "" || tool == "" || t.ToolName != tool || t.EndpointSlug != "default" || t.Mode == "" || strings.EqualFold(t.Mode, "off") || len(t.InputSchema) == 0 {
		return binding{}, denied
	}
	return binding{id, tool, instance, sha256.Sum256(page.Tools[0])}, nil
}

// Client belongs to a single managed turn. Only handles issued to this
// recipient can be inspected. There are no grant, approval or admin methods.
type Client struct {
	Profile string
	mu      sync.Mutex
	pending map[string]binding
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
	return c.dispatch(ctx, p.call, p.instance, name, args)
}

func (c *Client) dispatch(ctx context.Context, call invoke, instance, name string, args dict) (string, error) {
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
	c.mu.Lock()
	defer c.mu.Unlock()
	var before binding
	var err error
	if name == "approval_status" || name == "approval_card" {
		handle, _ := args["handle"].(string)
		b, ok := c.pending[handle]
		if !ok || instance != b.Instance {
			return "", denied
		}
		before, err = identity(call, b.ID, b.Tool, instance)
		if err != nil || before != b {
			return "", denied
		}
		args = dict{"handle": handle}
	} else {
		id, _ := args["connection"].(string)
		tool, _ := args["tool"].(string)
		payload, ok := args["arguments"].(map[string]any)
		if !ok {
			return "", denied
		}
		before, err = identity(call, id, tool, instance)
		if err != nil {
			return "", err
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
	after, err := identity(call, before.ID, before.Tool, instance)
	if err != nil || before != after || ctx.Err() != nil {
		return "", uncertain
	}
	var result struct{ Status, Handle string }
	if name == "call_tool" && json.Unmarshal(data, &result) == nil && result.Status == "pending_approval" && result.Handle != "" {
		if c.pending == nil {
			c.pending = map[string]binding{}
		}
		c.pending[result.Handle] = before
	}
	return string(data), nil
}
