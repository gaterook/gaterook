package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	v1 "github.com/gaterook/gaterook/backend/contracts/desktop/v1"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/programs"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/workspace"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"slices"
	"sync"
	"time"
)

type bootstrap struct {
	Version                  int
	Home, Profile, Challenge string
	Session, Storage         []byte
}

var opaque = regexp.MustCompile("^[a-zA-Z0-9_-]{16,80}$")

func code(e error) string {
	if e == nil {
		return ""
	}
	switch e.Error() {
	case "GRAI_UPGRADE_REQUIRED", "TRANSFER_DENIED", "SOURCE_BUSY", "LEGACY_UNLOCK_REQUIRED", "UNAVAILABLE", "BUSY", "DENIED", "INCOMPATIBLE", "INTEGRITY", "STALE", "CONFLICT", "IN_USE", "OTHER_ACCOUNT", "AUTH_REQUIRED", "ACCOUNT_UNVERIFIED", "EXPIRED", "RATE_LIMITED", "INVALID_INPUT", "OUTCOME_UNKNOWN", "CANCELLED", "AUTHOR_REQUIRED", "CHANGES_STAGED", "WORKTREE_CHANGED", "FOLDER_CHANGED", "REFUSED", "LIMIT", "FILE_CHANGED", "GIT_REQUIRED", "GITHUB_CLI_REQUIRED", "GITHUB_SIGN_IN", "FOLDER_PRIVATE", "NO_PLACE",
		"BRANCH_DIVERGED", "BASE_MISSING", "PUSH_FAILED", "PUSH_REFUSED", "PUSH_WORKFLOW", "PUSH_LFS", "PULL_MISSING",
		"SECRET", "KNOWN", "MEMORY_FULL":
		return e.Error()
	}
	if errors.Is(e, context.Canceled) {
		return "CANCELLED"
	}
	return "UNAVAILABLE"
}

// maxCrashes is how large the record of crashes gets before it begins again.
const maxCrashes = 1 << 20

// keepCrashes has a crash leave its words in the folder of the workspace, which belongs to the
// developer alone. Nobody reads the standard error, and work in the background has no witness.
func keepCrashes(root string) error {
	path := filepath.Join(root, "crash.log")
	if st, err := os.Lstat(path); err == nil && (!st.Mode().IsRegular() || st.Size() > maxCrashes) {
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	return debug.SetCrashOutput(f, debug.CrashOptions{})
}

// notes says beside the crashes why a message did not go through, once for each reason.
type notes struct {
	path string
	mu   sync.Mutex
	said map[string]bool
}

// add keeps the words. They name methods and errors, and nothing of what the messages carry.
func (n *notes) add(words string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.said[words] || len(n.said) >= 100 {
		return
	}
	if n.said == nil {
		n.said = map[string]bool{}
	}
	n.said[words] = true
	f, err := os.OpenFile(n.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return
	}
	defer f.Close()
	fmt.Fprintln(f, time.Now().UTC().Format(time.RFC3339), words)
}

// name is the method of a request for the notes, if there is such a one.
func name(method string) string {
	if v1.Methods[method] == "" && method != "cancel" {
		return "an unknown method"
	}
	return method
}

// answer sends what came of a request. If it cannot be written, only this answer is lost: the window
// hears that it is not there, and a change that has gone through is not one that failed.
func answer(c *ipc.Channel, n *notes, req ipc.Request, result any, status string) error {
	err := c.Send(req.ID, result, status)
	if errors.Is(err, ipc.Unfit) {
		n.add("The answer to " + name(req.Method) + " could not be written: " + err.Error())
		status = "UNAVAILABLE"
		if v1.Methods[req.Method] == "write" {
			status = "OUTCOME_UNKNOWN"
		}
		err = c.Send(req.ID, nil, status)
	}
	return err
}

// patience is how long a request waits for its turn before the core refuses it.
const patience = 20 * time.Second

// enter waits for a place and returns what gives it back. A window that opens asks for more in one
// moment than the core works on at once, so the others take their turn as they came. spare is nil
// for whatever can wait behind them. Without an answer nothing has begun: the request was
// cancelled, or it has waited for too long.
func enter(ctx context.Context, places, spare chan struct{}) (leave func()) {
	ctx, stop := context.WithTimeout(ctx, patience)
	defer stop()
	select {
	case places <- struct{}{}:
		return func() { <-places }
	case spare <- struct{}{}:
		return func() { <-spare }
	case <-ctx.Done():
		return nil
	}
}
func main() {
	boot := os.NewFile(3, "bootstrap")
	if boot == nil {
		os.Exit(2)
	}
	b, e := ipc.Read(boot)
	boot.Close()
	var init bootstrap
	if e != nil || ipc.Decode(b, &init) != nil || !opaque.MatchString(init.Challenge) || !opaque.MatchString(init.Profile) || len(init.Session) != 32 || len(init.Storage) != 32 || init.Version != 1 || !filepath.IsAbs(init.Home) {
		os.Exit(2)
	}
	clear(b)
	root := filepath.Join(init.Home, "workspace", "v1")
	c := ipc.Channel{In: os.Stdin, Out: os.Stdout, Key: init.Session, Profile: init.Profile}
	db, e := store.Open(root, init.Profile, init.Storage)
	clear(init.Storage)
	if e != nil {
		c.Send("workspace.ready", nil, "INTEGRITY")
		return
	}
	defer db.Close()
	// Without it everything works, and only a crash stays without a word.
	_ = keepCrashes(root)
	record := notes{path: filepath.Join(root, "crash.log")}
	ctx, cancel := context.WithCancel(context.Background())
	programs.Dir = filepath.Join(root, "tools")
	service := workspace.Service{DB: db, Root: root, Legacy: init.Home, Ctx: ctx}
	if service.Recover() != nil {
		c.Send("workspace.ready", nil, "INTEGRITY")
		return
	}
	if c.Send("workspace.ready", map[string]any{"version": 1, "profile": init.Profile, "challenge": init.Challenge, "build": "v3"}, "") != nil {
		return
	}
	var jobs sync.WaitGroup
	var active sync.Map
	slots := make(chan struct{}, 12)
	// Background requests can fill every ordinary slot. Keep bounded capacity for
	// the review, its commits and the request for a merge.
	reviews := make(chan struct{}, 4)
	defer func() { cancel(); jobs.Wait(); service.Wait() }()
	jobs.Go(func() { programs.Refresh(ctx) })
	seen := map[string]bool{}
	for {
		req, err := c.Receive()
		unfit := errors.Is(err, ipc.Unfit)
		if err != nil && !unfit {
			if !errors.Is(err, io.EOF) {
				record.add("The core ended, because it could not read the next message: " + err.Error())
			}
			return
		}
		deadline := time.UnixMilli(req.Deadline)
		if !opaque.MatchString(req.ID) || seen[req.ID] || len(seen) > 1000000 || time.Until(deadline) > 4*time.Minute {
			record.add("The core ended, because the ID or the deadline of a request was wrong: " + name(req.Method))
			return
		}
		seen[req.ID] = true
		if unfit {
			record.add("A request could not be read: " + name(req.Method))
			c.Send(req.ID, nil, "INVALID_INPUT")
			continue
		}
		if req.Method == "cancel" {
			var p struct{ ID string }
			if ipc.Decode(req.Input, &p) != nil {
				record.add("A request could not be read: cancel")
				continue
			}
			if stop, ok := active.Load(p.ID); ok {
				stop.(context.CancelFunc)()
			}
			continue
		}
		kind := v1.Methods[req.Method]
		if kind == "" || kind == "write" && !opaque.MatchString(req.Operation) || kind == "read" && req.Operation != "" || time.Until(deadline) <= 0 {
			c.Send(req.ID, nil, "INVALID_INPUT")
			continue
		}
		// Stopping and ending the access to apps never wait for a slot. The window's requests for
		// actions in the browser and in apps take none, because they stay open while there is
		// nothing to do. So does the one that waits for the developer.
		unlimited := slices.Contains([]string{"run.stop", "check.stop", "private.sites.next", "private.page.wait", "private.computer.next", "private.computer.revoke"}, req.Method)
		var spare chan struct{}
		if req.Method == "review.diff" || req.Method == "review.commit" || req.Method == "run.merge" || req.Method == "runs.survey" {
			spare = reviews
		}
		child, stop := context.WithDeadline(ctx, deadline)
		active.Store(req.ID, stop)
		jobs.Add(1)
		go func() {
			defer jobs.Done()
			defer stop()
			defer active.Delete(req.ID)
			if !unlimited {
				leave := enter(child, slots, spare)
				if leave == nil {
					c.Send(req.ID, nil, cmp.Or(code(child.Err()), "BUSY"))
					return
				}
				defer leave()
			}
			if kind == "write" && db.Reserve(req.Operation, req.Method) != nil {
				c.Send(req.ID, nil, "CONFLICT")
				return
			}
			var result any
			var err error
			if child.Err() != nil {
				err = child.Err()
			} else {
				result, err = service.Handle(child, req.Method, json.RawMessage(req.Input))
			}
			status := code(err)
			if kind == "write" {
				outcome := status
				if outcome == "" {
					outcome = "ok"
				}
				if db.Finish(req.Operation, outcome) != nil {
					status = "OUTCOME_UNKNOWN"
				}
			}
			if err := answer(&c, &record, req, result, status); err != nil {
				record.add("The core ended, because an answer did not reach the window: " + err.Error())
				cancel()
				os.Stdin.Close()
			}
		}()
	}
}
