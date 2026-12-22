//go:build darwin || linux

// This developer harness provisions a one-use authority into three freshly
// built artifacts. It has no path to a live destination. A release controller
// must instead use its own independently provisioned trust and OS identity.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/gaterook/gaterook/backend/internal/migration/broker"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/migration"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"golang.org/x/sys/unix"
)

func build(ctx context.Context, dir, out, module, cmd, pk string, synthetic bool, args ...string) (*broker.Program, error) {
	flags := "-X " + module + "/internal/upgrade.Authority=" + pk
	a := []string{"build", "-trimpath", "-ldflags", flags, "-o", out}
	if cmd == "gaterook-export" {
		if synthetic {
			// This test finds the ai/ directory by the path of its own source.
			a = []string{"test", "-c", "-trimpath=false", "-ldflags", flags, "-o", out, "./internal/migration"}
			args = []string{"-test.run=^TestSyntheticTransfer$", "-test.v"}
		} else {
			a = append(a, "-tags", "legacyexport", "./cmd/"+cmd)
		}
	} else {
		a = append(a, "./cmd/"+cmd)
	}
	goCmd := exec.CommandContext(ctx, "go", a...)
	goCmd.Dir = dir
	goCmd.Stderr = os.Stderr
	if err := goCmd.Run(); err != nil {
		return nil, err
	}
	if e := os.Chmod(out, 0500); e != nil {
		return nil, e
	}
	if runtime.GOOS == "darwin" {
		if exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", out).Run() != nil {
			return nil, upgrade.Denied
		}
	}
	h, e := upgrade.Binary(out)
	if e != nil {
		return nil, e
	}
	proc := exec.CommandContext(ctx, out, args...)
	proc.Dir = filepath.Dir(out)
	proc.Env = []string{"PATH=/usr/bin:/bin", "LANG=en_US.UTF-8"}
	proc.Stderr = os.Stderr
	proc.Stdout = os.Stdout
	return &broker.Program{Cmd: proc, Hash: h, Remote: true}, nil
}

func run() error {
	if len(os.Args) != 3 {
		return errors.New("expected a GRAI source checkout and a private rehearsal copy inside ai/")
	}
	root, e := os.Getwd()
	if e != nil {
		return e
	}
	scratch := filepath.Join(filepath.Dir(root), "ai")
	grai, e := filepath.Abs(os.Args[1])
	if e != nil {
		return e
	}
	source, e := filepath.Abs(os.Args[2])
	if e != nil || !strings.HasPrefix(source, scratch+string(filepath.Separator)) || upgrade.PrivateDirectory(source) != nil {
		return upgrade.Denied
	}
	synthetic := strings.HasPrefix(filepath.Base(source), "synthetic-transfer-")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, unix.SIGTERM)
	defer stop()
	info := migration.Inspect(ctx, source)
	if info.Code != "EXPORTER_REQUIRED" {
		return errors.New(info.Code)
	}
	fmt.Printf("schema=%d services=%d trackers=%d accounts=%d runs=%d\n", info.Schema, info.Services, info.Trackers, info.Accounts, info.Runs)
	stage, e := os.MkdirTemp(scratch, "rehearsal-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(stage)
	ws := filepath.Join(stage, "workspace")
	hub := filepath.Join(stage, "grai")
	for _, d := range []string{ws, hub} {
		if e = os.Mkdir(d, 0700); e != nil {
			return e
		}
	}
	public, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		return e
	}
	defer clear(key)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pk := hex.EncodeToString(public)
	const app = "github.com/gaterook/gaterook/backend"
	exporter, e := build(ctx, root, filepath.Join(stage, "gaterook-export"), app, "gaterook-export", pk, synthetic, "all")
	if e != nil {
		return e
	}
	importer, e := build(ctx, grai, filepath.Join(stage, "grai-import"), "github.com/gaterook/grai", "grai-import", pk, false)
	if e != nil {
		return e
	}
	local, e := build(ctx, root, filepath.Join(stage, "gaterook-import"), app, "gaterook-import", pk, false, "all")
	if e != nil {
		return e
	}
	var pairs []broker.Session
	for _, ch := range []struct {
		target        *broker.Program
		purpose, home string
		limit         int
	}{{importer, upgrade.Services, hub, info.Services}, {local, upgrade.Trackers, ws, info.Trackers}, {local, upgrade.History, ws, -1}} {
		a, b, err := broker.Pair()
		if err != nil {
			return err
		}
		one, e := broker.Connect(exporter, a)
		if e != nil {
			return e
		}
		two, e := broker.Connect(ch.target, b)
		if e != nil {
			return e
		}
		pairs = append(pairs, broker.Session{Source: one, Target: two, Purpose: ch.purpose, Limit: ch.limit, Destination: ch.home})
	}
	expires := time.Now().Add(4 * time.Minute)
	timer := time.AfterFunc(time.Until(expires), cancel)
	defer timer.Stop()
	programs := []*broker.Program{importer, local, exporter}
	for _, p := range programs {
		if e := p.Cmd.Start(); e != nil {
			return e
		}
		for _, f := range p.Cmd.ExtraFiles {
			f.Close()
		}
	}
	var wg sync.WaitGroup
	failures := make(chan string, 6)
	for _, s := range pairs {
		wg.Go(func() {
			if e := s.Approve(ctx, key, source, expires, true, func() error { return ctx.Err() }, func(r upgrade.Receipt) error { return nil }); e != nil {
				failures <- s.Purpose
			}
		})
	}
	for _, p := range programs {
		wg.Go(func() {
			if e := p.Cmd.Wait(); e != nil {
				failures <- filepath.Base(p.Cmd.Path)
				cancel()
			}
		})
	}
	wg.Wait()
	close(failures)
	if len(failures) > 0 {
		for f := range failures {
			fmt.Println("Incomplete:", f)
		}
		return upgrade.Denied
	}
	fmt.Println("Verified isolated publication. Rehearsal keys discarded.")
	return nil
}
func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
