package grai

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
)

type daemonInfo struct {
	Version, Instance, Address string
	PID, ProtocolVersion       int
	GoWorkers, PageApproval    bool
}

type localStatus struct {
	Running                               *bool
	Version, HomeDir, SocketPath, VaultID string
	PID, ProtocolVersion                  int
	Integrity                             struct {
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

func validMetadata(dir string) (daemonInfo, bool) {
	var meta daemonInfo
	path := filepath.Join(dir, "daemon.json")
	st, err := os.Lstat(path)
	if err != nil || st.Size() > 4096 || !privatePath(path, 0) {
		return meta, false
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 4096 || json.Unmarshal(raw, &meta) != nil {
		return meta, false
	}
	return meta, meta.Version == version && meta.ProtocolVersion == 1 &&
		meta.GoWorkers && meta.PageApproval && meta.Instance != "" && meta.PID > 1 && meta.Address == filepath.Join(dir, "daemon.sock")
}

// The status command never starts or upgrades a daemon. An existing home
// must identify the supported release before we invoke the starting CLI.
func running(home, profile string, first bool, inspect func(*localStatus) bool, start func() bool) (string, string, Status) {
	offline := Status{State: "offline", Version: version, Message: "GRAI is offline. Check the installation and retry."}
	incompatible := Status{State: "incompatible", Version: version, Message: "Check the GRAI home and supported release " + version + " before retrying."}
	shared := filepath.Join(home, ".grai")
	dir := filepath.Join(shared, "run")
	sock := filepath.Join(dir, "daemon.sock")
	metaPath := filepath.Join(dir, "daemon.json")
	if absent(shared) {
		if !first || !privatePath(profile, os.ModeDir) || !absent(registration(profile)) || os.Mkdir(shared, 0700) != nil || !start() {
			return "", "", offline
		}
	}
	if !privatePath(shared, os.ModeDir) || !privatePath(dir, os.ModeDir) || !absent(filepath.Join(dir, "uninstalling")) ||
		!privatePath(filepath.Join(shared, "grai.db"), 0) || !privatePath(filepath.Join(shared, "vault"), os.ModeDir) ||
		!privatePath(filepath.Join(shared, "vault", "keyring.json"), 0) || (!absent(sock) && !privatePath(sock, os.ModeSocket)) {
		return "", "", incompatible
	}
	meta, known := validMetadata(dir)
	if !known && !absent(metaPath) {
		return "", "", incompatible
	}
	check := func(s *localStatus) bool {
		return inspect(s) && s.Running != nil && s.Version == version && s.ProtocolVersion == 1 && s.HomeDir == shared && s.SocketPath == sock &&
			s.Installation.Problem == "" && (s.Installation.Record == nil || s.Installation.InPlace && s.Installation.Record.Version == version)
	}
	var live localStatus
	if !check(&live) {
		return "", "", offline
	}
	if !*live.Running {
		if profile == "" || !absent(sock) || (!known && live.Installation.Record == nil && !knownHome(profile, shared)) {
			return "", "", offline
		}
		live = localStatus{}
		if !start() || !check(&live) || !*live.Running {
			return "", "", offline
		}
		meta, known = validMetadata(dir)
	}
	if !known || !privatePath(sock, os.ModeSocket) || live.PID != meta.PID || live.VaultID == "" {
		return "", "", offline
	}
	if !live.Integrity.OK || live.Integrity.RecordProblem != "" || len(live.Integrity.Hold) > 0 && string(live.Integrity.Hold) != "null" {
		return "", "", Status{State: "unavailable", Version: version, Message: "Review integrity warnings in GRAI before using services."}
	}
	return meta.Instance, live.VaultID, Status{}
}

func localDaemon(ctx context.Context, exe, home, profile string, first bool) (string, string, Status) {
	return running(home, profile, first, func(live *localStatus) bool {
		return readCLI(cli(ctx, exe, home, "status", "--json"), live)
	}, func() bool {
		return verified(ctx, exe) && cli(ctx, exe, home, "daemon").Run() == nil
	})
}
