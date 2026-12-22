package agents

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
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

// passed is the state of some files when a check of them last succeeded.
type passed struct {
	running chan struct{}
	state   string
}

var passedChecks sync.Map

// unchanged runs a slow check of files once for each state of them. Callers at
// the same time wait for one run. Only a passed check is remembered, for the
// state from before it ran. Without a state it runs every time.
func unchanged(ctx context.Context, name string, state func() string, check func() bool) bool {
	before := state()
	if before == "" {
		return ctx.Err() == nil && check()
	}
	entry, _ := passedChecks.LoadOrStore(name, &passed{running: make(chan struct{}, 1)})
	last := entry.(*passed)
	select {
	case last.running <- struct{}{}:
		defer func() { <-last.running }()
	case <-ctx.Done():
	}
	if ctx.Err() != nil {
		return false
	}
	if before == last.state {
		return true
	}
	if !check() {
		return false
	}
	last.state = before
	return true
}

// fileStates sums up the state of files. It is empty when one has none.
func fileStates(paths ...string) string {
	all := ""
	for _, path := range paths {
		st, err := os.Lstat(path)
		if err != nil {
			return ""
		}
		state := fileState(st)
		if state == "" {
			return ""
		}
		all += state + "\n"
	}
	return all
}

// contentState sums up what a file in a profile says, or only one field of it.
// A runner that writes the same again changes nothing here. It is empty for a
// file that cannot be read.
func contentState(dir, name, field string) string {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return ""
	}
	defer root.Close()
	text, state, _, err := readText(root, name)
	if err != nil || state == "new" {
		return ""
	}
	if field != "" {
		var all map[string]json.RawMessage
		if json.Unmarshal([]byte(text), &all) != nil {
			return ""
		}
		state = fmt.Sprintf("%x", sha256.Sum256(all[field]))
	}
	return state
}

// verifiedCode reports whether the program at path carries this signature.
// Checking one reads the whole program, a second or more for the largest, and
// GateRook asks before every call of an agent. The answer holds until the
// program's file changes.
func verifiedCode(ctx context.Context, path, identifier, team string) bool {
	if runtime.GOOS != "darwin" || !filepath.IsAbs(path) || identifier == "" || team == "" {
		return false
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil || real != path {
		return false
	}
	return unchanged(ctx, path+"\x00"+identifier+"\x00"+team, func() string { return fileStates(path) }, func() bool {
		check := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", fmt.Sprintf(`-R=anchor apple generic and identifier "%s" and certificate leaf[subject.OU] = "%s"`, identifier, team), path)
		check.Env = []string{"PATH=/usr/bin:/bin"}
		return check.Run() == nil
	})
}

// isApp reports whether the folder at path is the app with this identifier.
// GateRook runs nothing from inside it and only asks the system to open it, so
// the app's signature is left to macOS and the person. Checking it takes up to
// four seconds.
func isApp(ctx context.Context, path, identifier string) bool {
	real, err := filepath.EvalSymlinks(path)
	if err != nil || real != path || !filepath.IsAbs(path) || filepath.Ext(path) != ".app" {
		return false
	}
	name := exec.CommandContext(ctx, "/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", filepath.Join(path, "Contents", "Info.plist"))
	name.Env = []string{"PATH=/usr/bin:/bin"}
	said, err := boundedOutput(name, 1024)
	return err == nil && strings.TrimSpace(string(said)) == identifier
}
func desktopCommand(ctx context.Context, path, identifier string) (*exec.Cmd, error) {
	if !isApp(ctx, path, identifier) {
		return nil, unavailable
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/open", "-g", "-a", path)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	return cmd, nil
}

func launchApp(ctx context.Context, path, identifier string) error {
	cmd, err := desktopCommand(ctx, path, identifier)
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
