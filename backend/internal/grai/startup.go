package grai

import (
	"context"
	stdjson "encoding/json"
	"encoding/json/v2"
	"os"
	"path/filepath"
)

// daemonInfo has the parts of daemon.json that the workspace relies on. Later
// releases may add more.
type daemonInfo struct {
	Version         string `json:"version"`
	Instance        string `json:"instance"`
	Address         string `json:"address"`
	StartedAt       string `json:"startedAt"`
	PID             int    `json:"pid"`
	PageApproval    bool   `json:"pageApproval"`
	GateRookConsole int    `json:"gateRookConsole"`
}

type localStatus struct {
	Running                                         *bool
	Version, HomeDir, SocketPath, VaultID, Instance string
	PID                                             int
	Integrity                                       struct {
		OK            bool
		RecordProblem string
		Hold          stdjson.RawMessage
	}
}

const offlineMessage = "GRAI did not start. GateRook tries again automatically. Run grai status in Terminal for details."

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
	return meta, meta.Version != "" && meta.PageApproval && meta.Instance != "" && meta.PID > 1 && meta.Address == filepath.Join(dir, "daemon.sock")
}

// running returns the daemon of this home and starts it when needed. GRAI's own
// start command clears what a crash left behind and replaces a daemon older
// than the CLI. A daemon newer than the CLI is fine: another copy of GRAI, such
// as the one in Claude Desktop, can start it.
func running(home, profile, build string, first bool, inspect func(*localStatus) bool, start func() bool) (daemonInfo, string, Status) {
	offline := Status{State: "offline", Version: build, Message: offlineMessage}
	shared := filepath.Join(home, ".grai")
	dir := filepath.Join(shared, "run")
	sock := filepath.Join(dir, "daemon.sock")
	db, vault := filepath.Join(shared, "grai.db"), filepath.Join(shared, "vault")
	keyring := filepath.Join(vault, "keyring.json")
	if !absent(filepath.Join(dir, "uninstalling")) {
		offline.Message = uninstalling.Error()
		return daemonInfo{}, "", offline
	}
	// Without a database and a vault, GRAI is new here or was removed with its
	// data. GRAI sets up a new home on its first start.
	if absent(db) && absent(keyring) {
		if !first || !absent(shared) && !privatePath(shared, os.ModeDir) || !start() {
			return daemonInfo{}, "", offline
		}
	}
	// `grai uninstall` keeps the data and removes the run directory.
	if !privatePath(shared, os.ModeDir) || !privatePath(db, 0) || !privatePath(vault, os.ModeDir) || !privatePath(keyring, 0) ||
		!absent(dir) && !privatePath(dir, os.ModeDir) || !absent(sock) && !privatePath(sock, os.ModeSocket) {
		return daemonInfo{}, "", Status{State: "incompatible", Version: build, Message: "GRAI's folder ~/.grai is incomplete or open to other users. Run grai doctor in Terminal for details."}
	}
	var meta daemonInfo
	var live localStatus
	// The status command never starts or upgrades a daemon.
	check := func() bool {
		live = localStatus{}
		return inspect(&live) && live.Running != nil && live.HomeDir == shared && live.SocketPath == sock
	}
	ready := func() bool {
		var known bool
		meta, known = validMetadata(dir)
		return known && *live.Running && live.Version == meta.Version && !older(meta.Version, build) && live.PID == meta.PID &&
			live.Instance == meta.Instance && live.VaultID != "" && privatePath(sock, os.ModeSocket)
	}
	if !check() {
		return daemonInfo{}, "", offline
	}
	if !ready() && (profile == "" || !start() || !check() || !ready()) {
		return daemonInfo{}, "", offline
	}
	if !live.Integrity.OK || live.Integrity.RecordProblem != "" || len(live.Integrity.Hold) > 0 && string(live.Integrity.Hold) != "null" {
		return daemonInfo{}, "", Status{State: "unavailable", Version: meta.Version, Message: "Review integrity warnings in GRAI before using services."}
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
