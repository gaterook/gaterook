package agents

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

func sessionKey(req Request, account string) string {
	scope := sha256.Sum256([]byte(strings.Join(append([]string{req.Agent, account, req.Profile}, req.Directories...), "\x00")))
	key := hex.EncodeToString(scope[:]) + ":"
	if usesCLIAccount(req.Profile) {
		return localBinding + key
	}
	if usesExtraProfile(req.Profile) {
		return extraBinding + key
	}
	return key
}

func verifiedCode(ctx context.Context, path, identifier, team string) bool {
	if runtime.GOOS != "darwin" || !filepath.IsAbs(path) || identifier == "" || team == "" {
		return false
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil || real != path {
		return false
	}
	check := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", fmt.Sprintf(`-R=anchor apple generic and identifier "%s" and certificate leaf[subject.OU] = "%s"`, identifier, team), path)
	check.Env = []string{"PATH=/usr/bin:/bin"}
	return check.Run() == nil
}
func verifyApp(ctx context.Context, path, identifier, team string) bool {
	st, err := os.Lstat(path)
	return err == nil && st.IsDir() && filepath.Ext(path) == ".app" && verifiedCode(ctx, path, identifier, team)
}
func desktopCommand(ctx context.Context, path, identifier, team string) (*exec.Cmd, error) {
	if !verifyApp(ctx, path, identifier, team) {
		return nil, unavailable
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/open", "-g", "-a", path)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	return cmd, nil
}

func launchApp(ctx context.Context, path, identifier, team string) error {
	cmd, err := desktopCommand(ctx, path, identifier, team)
	if err != nil || cmd.Run() != nil {
		return unavailable
	}
	return nil
}

// Grant a single provider only its private configuration, a throwaway cwd,
// TLS tunnels to its service, and (during a turn) one local MCP listener.
func managedCmd(ctx context.Context, exe, profileDir, scratch string, hosts, args, extraEnv []string, localPort int, provider string) (*exec.Cmd, error) {
	if runtime.GOOS != "darwin" || localPort < 0 || localPort > 65535 {
		return nil, unavailable
	}
	for _, dir := range []string{profileDir, scratch} {
		real, e := filepath.EvalSymlinks(dir)
		st, err := os.Lstat(dir)
		if err != nil || e != nil || real != dir || !filepath.IsAbs(dir) || dir == "/" || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
			return nil, unavailable
		}
	}
	addr, port, err := providerProxy(ctx, func(host string) bool {
		dns, ok := strings.CutSuffix(strings.ToLower(host), ":443")
		return ok && slices.Contains(hosts, dns)
	})
	if err != nil {
		return nil, err
	}
	policy := fmt.Sprintf(profile, port)
	opts := []string{"-D", "BINARY=" + exe, "-D", "PROFILE=" + profileDir, "-D", "WORK=" + scratch}
	if localPort != 0 {
		policy += fmt.Sprintf("(allow network-outbound (remote ip \"localhost:%d\"))\n", localPort)
	}
	if slices.Contains(args, "--process-per-session") || len(args) > 0 && args[0] == "usage" {
		policy += `(allow process-fork)
(allow file-read* (literal "/private/etc/hosts"))
(allow network-bind network-inbound (local ip "localhost:*"))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))
`
	}
	if filepath.Base(exe) == "node" && len(args) > 1 && args[1] == filepath.Join(filepath.Dir(exe), "index.js") {
		opts = append(opts, "-D", "MODULES="+filepath.Dir(exe))
		policy += "(allow file-read* file-map-executable (subpath (param \"MODULES\")))\n"
	}
	if usesCLIAccount(profileDir) {
		if filepath.Base(profileDir) != provider {
			return nil, unavailable
		}
		switch provider {
		case "antigravity":
			params, rule, err := localAuthPolicy(profileDir, provider)
			if err != nil {
				return nil, unavailable
			}
			opts = append(opts, params...)
			policy += rule
		case "cursor":
			params, rule, home, err := cursorAuthPolicy(profileDir)
			if err != nil {
				return nil, err
			}
			opts = append(opts, params...)
			policy += rule
			extraEnv = append(extraEnv, "HOME="+home)
		}
	}
	opts = append(opts, "-p", policy, exe)
	cmd := exec.CommandContext(ctx, "/usr/bin/sandbox-exec", append(opts, args...)...)
	cmd.Dir = scratch
	cmd.Env = append([]string{"HOME=" + profileDir, "TMPDIR=" + scratch, "PATH=/usr/bin:/bin", "XDG_CONFIG_HOME=" + profileDir + "/config", "XDG_CACHE_HOME=" + profileDir + "/cache", "XDG_DATA_HOME=" + profileDir + "/data", "HTTPS_PROXY=" + addr, "HTTP_PROXY=" + addr, "NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost"}, extraEnv...)
	cmd.WaitDelay = time.Second
	return cmd, nil
}
