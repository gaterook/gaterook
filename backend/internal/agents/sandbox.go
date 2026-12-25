package agents

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// An isolated provider sees its own profile and a clean scratch directory.
// A CLI account grants separate access to its credential. No project
// configuration, user shell, agent socket, helper or MCP config is inherited.
const profile = `(version 1)
(deny default)
(import "system.sb")
(allow process-exec (literal (param "BINARY")))
(allow file-read* file-map-executable (literal (param "BINARY")))
(allow file-read* file-write* (subpath (param "PROFILE")) (subpath (param "WORK")))
(allow file-read* (subpath "/private/etc/ssl") (literal "/private/etc/localtime"))
(allow file-read-metadata (path-ancestors (param "PROFILE")) (path-ancestors (param "WORK")) (path-ancestors (param "BINARY")))
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))
(allow network-outbound (remote ip "localhost:%d"))
`

// The models of Codex reach every tool through a script, and a second program of
// the same installation runs it. That program stays in the sandbox of Codex, and
// Codex can start no other.
const toolHost = `(allow process-fork)
(allow process-exec (literal (param "HOST")))
(allow file-read* file-map-executable (literal (param "HOST")))
`

var noToolHost = errors.New("This Codex installation has no signed codex-code-mode-host beside codex, so its models cannot use any tool. Install Codex again, then choose Scan again.")

const codexHostName = "codex-code-mode-host"

// codexHost returns the program that runs the scripts. Codex looks for it only in
// its own folder.
func codexHost(ctx context.Context, exe string) (string, error) {
	host := filepath.Join(filepath.Dir(exe), codexHostName)
	if st, err := os.Lstat(host); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 || !verifiedCode(ctx, host, codexHostName, codexTeam) {
		if ctx.Err() != nil {
			return "", unavailable
		}
		return "", noToolHost
	}
	return host, nil
}

// Provide only TLS tunnels to the selected provider. The operating system
// prevents the managed process from connecting directly to arbitrary hosts.
func proxy(ctx context.Context) (string, int, error) {
	return providerProxy(ctx, permittedHost)
}
func providerProxy(ctx context.Context, permit func(string) bool) (string, int, error) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", 0, unavailable
	}
	srv := &http.Server{
		ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 8192,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodConnect || !permit(r.Host) || r.RequestURI != r.Host {
				http.Error(w, "Denied", 403)
				return
			}
			dialer := net.Dialer{Timeout: 10 * time.Second}
			up, err := dialer.DialContext(ctx, "tcp", r.Host)
			if err != nil {
				http.Error(w, "Unavailable", 502)
				return
			}
			defer up.Close()
			client, rw, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer client.Close()
			stop := context.AfterFunc(ctx, func() { up.Close(); client.Close() })
			defer stop()
			if _, err := io.WriteString(client, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
				return
			}
			go func() { io.Copy(up, rw); up.Close() }()
			io.Copy(client, up)
		}),
	}
	go srv.Serve(l)
	context.AfterFunc(ctx, func() { srv.Close() })
	return "http://" + l.Addr().String(), l.Addr().(*net.TCPAddr).Port, nil
}

func permittedHost(h string) bool {
	switch strings.ToLower(h) {
	case "chatgpt.com:443", "api.openai.com:443", "auth.openai.com:443":
		return true
	}
	return false
}

func sandbox(ctx context.Context, exe, dir string) (*exec.Cmd, error) {
	if usesCLIAccount(dir) && filepath.Base(dir) != "codex" {
		return nil, unavailable
	}
	if err := checkProfile(dir); err != nil {
		return nil, err
	}
	host, err := codexHost(ctx, exe)
	if err != nil {
		return nil, err
	}
	scratch, err := os.MkdirTemp("", "gaterook-codex-*")
	if err != nil {
		return nil, unavailable
	}
	scratch, err = filepath.EvalSymlinks(scratch)
	if err != nil {
		return nil, unavailable
	}
	context.AfterFunc(ctx, func() { os.RemoveAll(scratch) })
	addr, port, err := proxy(ctx)
	if err != nil {
		return nil, err
	}
	args := []string{"-D", "BINARY=" + exe, "-D", "HOST=" + host, "-D", "WORK=" + scratch, "-D", "PROFILE=" + dir}
	policy := fmt.Sprintf(profile, port) + toolHost
	if usesCLIAccount(dir) {
		params, rule, err := localAuthPolicy(dir, "codex")
		if err != nil {
			return nil, unavailable
		}
		args = append(args, params...)
		policy += rule
	}
	args = append(args, "-p", policy, exe, "app-server", "--stdio", "-c", `cli_auth_credentials_store="file"`, "-c", "project_root_markers=[]", "-c", `web_search="disabled"`)
	for _, name := range []string{"apps", "plugins", "shell_tool", "shell_snapshot", "unified_exec", "in_app_browser", "in_app_local_automation"} {
		args = append(args, "--disable", name)
	}
	// Without the first feature a subagent has none of the tools GateRook provides,
	// without the second one Codex can ask the developer nothing.
	args = append(args, "--enable", "multi_agent_v2_dynamic_tools", "--enable", "default_mode_request_user_input", "-c", "suppress_unstable_features_warning=true")
	cmd := exec.CommandContext(ctx, "/usr/bin/sandbox-exec", args...)
	cmd.Dir = scratch
	cmd.Env = []string{"HOME=" + scratch, "CODEX_HOME=" + dir, "TMPDIR=" + scratch, "PATH=/usr/bin:/bin", "HTTPS_PROXY=" + addr, "HTTP_PROXY=" + addr}
	cmd.WaitDelay = time.Second
	return cmd, nil
}
