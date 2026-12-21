package grai

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

type daemonInfo struct {
	Version, Instance, Address, StartedAt string
	PID, ProtocolVersion                  int
	GoWorkers, PageApproval               bool
	GateRookConsole                       int
}

type localStatus struct {
	Running                                         *bool
	Version, HomeDir, SocketPath, VaultID, Instance string
	PID, ProtocolVersion                            int
	Integrity                                       struct {
		OK            bool
		RecordProblem string
		Hold          json.RawMessage
	}
	Installation struct {
		Problem string
		InPlace bool
		Record  *struct{ Version string }
	}
}

func privatePath(path string, kind os.FileMode) bool {
	st, err := os.Lstat(path)
	if err != nil || st.Mode().Type() != kind || !trustedOwner(st) || st.Mode().Perm()&0077 != 0 {
		return false
	}
	real, err := filepath.EvalSymlinks(path)
	return err == nil && real == path && filepath.IsAbs(path)
}

func absent(path string) bool {
	_, err := os.Lstat(path)
	return os.IsNotExist(err)
}

// In addition to the pinned release, allow signed local builds from that
// tag only when both the CLI and daemon support the desktop console.
// The package installer separately requires the exact release bytes.
var localBuild = regexp.MustCompile(`^` + regexp.QuoteMeta(version) + `\+(dirty|[0-9]{1,10}\.g[0-9a-f]{7,40}(\.dirty)?)$`)

func supportedBuild(build string, console int) bool {
	return build == version || console == 1 && localBuild.MatchString(build)
}

func validMetadata(dir string) (daemonInfo, bool) {
	var meta daemonInfo
	path := filepath.Join(dir, "daemon.json")
	st, err := os.Lstat(path)
	if err != nil || st.Size() > 4096 || !privatePath(path, 0) {
		return meta, false
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 4096 || ipc.Decode(raw, &meta) != nil {
		return meta, false
	}
	return meta, supportedBuild(meta.Version, meta.GateRookConsole) && meta.ProtocolVersion == 1 &&
		meta.GoWorkers && meta.PageApproval && meta.Instance != "" && meta.PID > 1 && meta.Address == filepath.Join(dir, "daemon.sock")
}

// The status command never starts or upgrades a daemon. An existing home
// must identify the supported release before we invoke the starting CLI.
func running(home, profile, build string, first bool, inspect func(*localStatus) bool, start func() bool) (daemonInfo, string, Status) {
	offline := Status{State: "offline", Version: build, Message: "GRAI is offline. Check the installation and retry."}
	incompatible := Status{State: "incompatible", Version: build, Message: "Check the GRAI home and make sure the daemon matches the installed CLI (" + build + ")."}
	if build != version {
		incompatible.Message = "Install a signed GRAI build with embedded console support and restart GRAI."
		offline.Message = "Check that the signed GRAI build supports the embedded console, then restart GRAI and retry."
	}
	shared := filepath.Join(home, ".grai")
	dir := filepath.Join(shared, "run")
	sock := filepath.Join(dir, "daemon.sock")
	metaPath := filepath.Join(dir, "daemon.json")
	if absent(shared) {
		if !first || !privatePath(profile, os.ModeDir) || !absent(registration(profile)) || os.Mkdir(shared, 0700) != nil || !start() {
			return daemonInfo{}, "", offline
		}
	}
	if !privatePath(shared, os.ModeDir) || !privatePath(dir, os.ModeDir) || !absent(filepath.Join(dir, "uninstalling")) ||
		!privatePath(filepath.Join(shared, "grai.db"), 0) || !privatePath(filepath.Join(shared, "vault"), os.ModeDir) ||
		!privatePath(filepath.Join(shared, "vault", "keyring.json"), 0) || (!absent(sock) && !privatePath(sock, os.ModeSocket)) {
		return daemonInfo{}, "", incompatible
	}
	meta, known := validMetadata(dir)
	if !known && !absent(metaPath) || known && meta.Version != build {
		return daemonInfo{}, "", incompatible
	}
	check := func(s *localStatus) bool {
		// GRAI records only the release floor in installed.json. The live
		// daemon, CLI and MCP handshake must still agree on build metadata.
		return inspect(s) && s.Running != nil && s.Version == build && s.ProtocolVersion == 1 && s.HomeDir == shared && s.SocketPath == sock &&
			s.Installation.Problem == "" && (s.Installation.Record == nil || s.Installation.InPlace && s.Installation.Record.Version == version)
	}
	var live localStatus
	if !check(&live) {
		return daemonInfo{}, "", offline
	}
	if !*live.Running {
		if profile == "" || !absent(sock) || (!known && live.Installation.Record == nil && !knownHome(profile, shared)) {
			return daemonInfo{}, "", offline
		}
		live = localStatus{}
		if !start() || !check(&live) || !*live.Running {
			return daemonInfo{}, "", offline
		}
		meta, known = validMetadata(dir)
	}
	if !known || meta.Version != build || !privatePath(sock, os.ModeSocket) || live.PID != meta.PID || live.Instance != meta.Instance || live.VaultID == "" {
		return daemonInfo{}, "", offline
	}
	if !live.Integrity.OK || live.Integrity.RecordProblem != "" || len(live.Integrity.Hold) > 0 && string(live.Integrity.Hold) != "null" {
		return daemonInfo{}, "", Status{State: "unavailable", Version: build, Message: "Review integrity warnings in GRAI before using services."}
	}
	return meta, live.VaultID, Status{}
}

func localDaemon(ctx context.Context, exe, home, profile, build string, first bool) (daemonInfo, string, Status) {
	return running(home, profile, build, first, func(live *localStatus) bool {
		return readCLI(cli(ctx, exe, home, "status", "--json"), live)
	}, func() bool {
		return verified(ctx, exe) && cli(ctx, exe, home, "daemon").Run() == nil
	})
}
