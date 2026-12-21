//go:build darwin && cgo

package migration

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"github.com/gaterook/gaterook/backend/internal/grai"
	"github.com/gaterook/gaterook/backend/internal/migration/broker"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

// A signed build pins the separately approved, short-lived transition
// binaries. No downloaded path, manifest or file beside them can add trust.
// Removing a pin in an update revokes that artifact.
var ExporterDigest, ImporterDigest, RetirementUnix string

func signed(ctx context.Context, path, id string) bool {
	if real, e := filepath.EvalSymlinks(path); e != nil || real != path {
		return false
	}
	rule := `-R=anchor apple generic and identifier "` + id + `" and certificate leaf[subject.OU] = "3TQQT549QW" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and not entitlement["com.apple.security.get-task-allow"] exists`
	p := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", rule, path)
	p.Env = []string{"PATH=/usr/bin:/bin"}
	return p.Run() == nil
}
func artifact(ctx context.Context, dir, name, id, digest string, args ...string) (*broker.Program, error) {
	path := filepath.Join(dir, name)
	if len(digest) != 64 || !signed(ctx, path, id) {
		return nil, unavailable
	}
	hash, e := upgrade.Binary(path)
	if e != nil || digest != hash {
		return nil, errTrust
	}
	cmd := exec.CommandContext(ctx, path, args...)
	home, e := os.UserHomeDir()
	if e != nil {
		return nil, errTrust
	}
	cmd.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "LANG=en_US.UTF-8"}
	cmd.Dir = dir
	return &broker.Program{Cmd: cmd, Hash: hash, Remote: true}, nil
}
func Launch(ctx context.Context, db *store.Store, src, root string, req Request) error {
	ctx, cancel := context.WithTimeout(ctx, 220*time.Second)
	defer cancel()
	expires, _ := ctx.Deadline()
	retired, e := strconv.ParseInt(RetirementUnix, 10, 64)
	if e != nil || expires.Unix() >= retired {
		return unavailable
	}
	exe, e := os.Executable()
	if e != nil || !signed(ctx, exe, "com.gaterook.workspace.core") {
		return errTrust
	}
	home, e := os.UserHomeDir()
	if e != nil || src != filepath.Join(home, ".gaterook") || root != filepath.Join(src, "workspace", "v1") {
		return errTrust
	}
	p := Inspect(ctx, src)
	if p.Code != "EXPORTER_REQUIRED" {
		return errors.New(p.Code)
	}
	if p.Schema != 132 || req.Services != p.Services || req.Trackers != p.Trackers || req.Accounts != p.Accounts || req.Runs != p.Runs {
		return errStale
	}
	var scopes []string
	switch req.Scope {
	case "services":
		scopes = []string{upgrade.Services}
	case "trackers":
		scopes = []string{upgrade.Trackers}
	case "history":
		scopes = []string{upgrade.History}
	case "all":
		scopes = []string{upgrade.Services, upgrade.Trackers, upgrade.History}
	default:
		return errTrust
	}
	if req.Scope == "all" || req.Scope == "services" {
		release, ok := grai.PauseStartup(ctx)
		if !ok {
			return errors.New("BUSY")
		}
		defer release()
		if !grai.SupportsImport(ctx, root) {
			return errors.New("GRAI_UPGRADE_REQUIRED")
		}
	}
	dir := filepath.Join(filepath.Dir(exe), "transition")
	exporter, e := artifact(ctx, dir, "gaterook-export", "com.gaterook.workspace.export", ExporterDigest, req.Scope)
	if e != nil {
		return e
	}
	programs := []*broker.Program{exporter}
	var profile string
	if rev, e := db.Get("owner", &profile); e != nil || rev == 0 {
		return errTrust
	}
	hash, e := upgrade.Binary(exe)
	if e != nil {
		return errTrust
	}
	local := &broker.Program{Cmd: &exec.Cmd{Path: exe}, Hash: hash}
	pub, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		return errTrust
	}
	defer clear(key)
	var pairs []broker.Session
	var receivers []func() error
	var files []*os.File
	defer func() {
		for _, file := range files {
			file.Close()
		}
	}()
	for _, purpose := range scopes {
		target, destination, limit := local, root, -1
		if purpose == upgrade.Services {
			destination = filepath.Join(home, ".grai")
			limit = p.Services
			target, e = artifact(ctx, dir, "grai-import", "com.gaterook.grai", ImporterDigest)
			if e != nil {
				return e
			}
			programs = append(programs, target)
		} else if purpose == upgrade.Trackers {
			limit = p.Trackers
		}
		a, b, err := broker.Pair()
		if err != nil {
			return errTrust
		}
		files = append(files, a, b)
		one, e := broker.Connect(exporter, a)
		if e != nil {
			return errTrust
		}
		defer one.Control.Close()
		two, e := broker.Connect(target, b)
		if e != nil {
			return errTrust
		}
		defer two.Control.Close()
		pairs = append(pairs, broker.Session{Source: one, Target: two, Purpose: purpose, Destination: destination, Limit: limit})
		if target == local {
			f := target.Cmd.ExtraFiles
			ctl, e := net.FileConn(f[0])
			if e != nil {
				return errTrust
			}
			defer ctl.Close()
			data, e := net.FileConn(f[1])
			if e != nil {
				return errTrust
			}
			defer data.Close()
			f[0].Close()
			f[1].Close()
			target.Cmd.ExtraFiles = nil
			receivers = append(receivers, func() error {
				c, e := upgrade.OpenSockets(ctx, upgrade.Target, purpose, ctl, data, hex.EncodeToString(pub))
				if e != nil {
					return e
				}
				defer c.Close()
				return ReceiveLocal(ctx, db, c, profile)
			})
		}
	}
	current := func() error {
		if time.Now().Unix() >= retired || ctx.Err() != nil {
			return errStale
		}
		return nil
	}
	record := func(r upgrade.Receipt) error {
		if r.Purpose != upgrade.Services {
			return nil
		}
		var previous upgrade.Receipt
		n, err := db.Get("migration/services/latest", &previous)
		if err != nil {
			return errTrust
		}
		return db.Put("migration/services/latest", n, r)
	}
	var wg sync.WaitGroup
	var once sync.Once
	var failure error
	dispatch := func(run func() error) {
		wg.Go(func() {
			if err := run(); err != nil {
				once.Do(func() { failure = upgrade.Denied; cancel() })
			}
		})
	}
	for _, proc := range programs {
		if e = proc.Cmd.Start(); e != nil {
			cancel()
			wg.Wait()
			return unavailable
		}
		for _, f := range proc.Cmd.ExtraFiles {
			f.Close()
		}
		dispatch(proc.Cmd.Wait)
	}
	done := context.AfterFunc(ctx, func() {
		for _, pair := range pairs {
			pair.Source.Control.Close()
			pair.Target.Control.Close()
		}
	})
	defer done()
	for _, pair := range pairs {
		dispatch(func() error { return pair.Approve(ctx, key, src, expires, false, current, record) })
	}
	for _, receive := range receivers {
		dispatch(receive)
	}
	wg.Wait()
	return failure
}
