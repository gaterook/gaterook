package grai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func quiet(Status) {}

func TestExistingGrants(t *testing.T) {
	if authorized(nil) {
		t.Fatal("implicit grant change")
	}
	a := grant{Name: "GateRook", Endpoint: "default", EndpointID: "ep_default", Status: "active"}
	if !authorized([]grant{a}) {
		t.Fatal("existing account")
	}
	b := a
	b.RevokedAt = "now"
	if authorized([]grant{a, b}) {
		t.Fatal("regranted a revoked client")
	}
}
func TestAuthorizedPages(t *testing.T) {
	pages := []string{
		`{"total":2,"tools":[{"connectionId":"a","connectionName":"dup","endpointSlug":"default"}],"nextOffset":1}`,
		`{"total":2,"tools":[{"connectionId":"b","connectionName":"dup","endpointSlug":"default"}]}`,
	}
	list, err := inventory(func(name string, params dict) (json.RawMessage, error) {
		if name != "find_tools" {
			t.Fatal(name)
		}
		return []byte(pages[params["offset"].(int)]), nil
	})
	if err != nil || len(list) != 2 || list[1].ID != "b" {
		t.Fatal(list, err)
	}
	if _, err := inventory(func(_ string, _ dict) (json.RawMessage, error) {
		return []byte(`{"tools":[],"total":3,"nextOffset":0}`), nil
	}); err == nil {
		t.Fatal("accepted partial page")
	}
}
func TestRevocationAndApprovalScope(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	grants := true
	calls := 0
	invoke := func(name string, args dict) (json.RawMessage, error) {
		switch name {
		case "find_tools":
			if !grants {
				return nil, denied
			}
			return []byte(`{"total":1,"tools":[{"connectionId":"a","endpointSlug":"default","toolName":"inspect","mode":"approval","inputSchema":{"type":"object"}}]}`), nil
		case "call_tool":
			calls++
			return []byte(`{"status":"pending_approval","handle":"p"}`), nil
		case "approval_status":
			grants = false
			return []byte(`{"status":"completed","result":"secret"}`), nil
		}
		t.Fatal(name)
		return nil, nil
	}
	var client Client
	args := dict{"connection": "a", "tool": "inspect", "arguments": dict{}}
	if _, err := client.dispatch(ctx, invoke, "call_tool", args); err != nil {
		t.Fatal(err)
	}
	check := dict{"handle": "p"}
	if _, err := new(Client).dispatch(ctx, invoke, "approval_status", check); err == nil {
		t.Fatal("wrong recipient")
	}
	if data, err := client.dispatch(ctx, invoke, "approval_status", check); !errors.Is(err, uncertain) || data != "" {
		t.Fatal(data, err)
	}
	if _, err := client.dispatch(ctx, invoke, "call_tool", args); err == nil || calls != 1 {
		t.Fatal("replayed service call")
	}
	cancel()
	if _, err := client.dispatch(ctx, invoke, "list_connections", nil); err == nil {
		t.Fatal("expired")
	}
}

func TestCallsStayInTheirEnvironments(t *testing.T) {
	env, calls := "", 0
	invoke := func(name string, _ dict) (json.RawMessage, error) {
		if name == "find_tools" {
			return fmt.Appendf(nil, `{"total":1,"tools":[{"connectionId":"a","endpointSlug":"default","toolName":"inspect","mode":"read","env":%q,"inputSchema":{"type":"object"}}]}`, env), nil
		}
		calls++
		return []byte(`{"rows":[]}`), nil
	}
	args := dict{"connection": "a", "tool": "inspect", "arguments": dict{}}
	limited := Client{Environments: []string{"dev", "stage"}}
	for _, name := range []string{"call_read_tool", "call_tool"} {
		for _, env = range []string{"prod", "PROD", "production", "", "dev "} {
			if data, err := limited.dispatch(t.Context(), invoke, name, args); err == nil || data != "" || calls != 0 {
				t.Errorf("%s reached %q: %q %v", name, env, data, err)
			}
		}
		for _, env = range []string{"dev", "stage", "DEV"} {
			if _, err := limited.dispatch(t.Context(), invoke, name, args); err != nil || calls != 1 {
				t.Errorf("%s did not reach %q: %v", name, env, err)
			}
			calls = 0
		}
		env = "prod"
		if _, err := new(Client).dispatch(t.Context(), invoke, name, args); err != nil || calls != 1 {
			t.Error("a turn without limits is limited", name, err)
		}
		calls = 0
	}
}

func TestSubagentsCallSideBySide(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls atomic.Int32
		release := make(chan bool)
		invoke := func(name string, args dict) (json.RawMessage, error) {
			switch name {
			case "find_tools":
				return []byte(`{"total":1,"tools":[{"connectionId":"a","endpointSlug":"default","toolName":"inspect","mode":"approval","inputSchema":{"type":"object"}}]}`), nil
			case "call_tool":
				n := calls.Add(1)
				<-release
				return fmt.Appendf(nil, `{"status":"pending_approval","handle":"p%d"}`, n), nil
			}
			return []byte(`{"status":"pending_approval"}`), nil
		}
		var client Client
		var work sync.WaitGroup
		for range 2 {
			work.Go(func() {
				if _, err := client.dispatch(t.Context(), invoke, "call_tool", dict{"connection": "a", "tool": "inspect", "arguments": dict{}}); err != nil {
					t.Error(err)
				}
			})
		}
		synctest.Wait()
		if calls.Load() != 2 {
			t.Error("one call waits for the other")
		}
		close(release)
		work.Wait()
		for handle, known := range map[string]bool{"p1": true, "p2": true, "p3": false} {
			if _, err := client.dispatch(t.Context(), invoke, "approval_status", dict{"handle": handle}); (err == nil) != known {
				t.Error(handle, err)
			}
		}
	})
}

// GRAI starts MCP servers of others, and macOS would count them as a part of GateRook.
func TestCLIAnswersForItself(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	home := t.TempDir()
	exe := filepath.Join(home, "grai")
	if err := os.WriteFile(exe, []byte(`#!/usr/bin/python3 -I
import ctypes, json, os, sys
own = ctypes.CDLL(None).responsibility_get_pid_responsible_for_pid(os.getpid()) == os.getpid()
print(json.dumps({"Own": own, "Args": sys.argv[1:], "Home": os.environ["HOME"], "Folder": os.getcwd()}))
`), 0700); err != nil {
		t.Fatal(err)
	}
	var said struct {
		Own          bool
		Args         []string
		Home, Folder string
	}
	if !readCLI(cli(t.Context(), exe, home, "status", "--json"), &said) {
		t.Fatal("no answer")
	}
	folder, err := filepath.EvalSymlinks(home)
	if err != nil || !said.Own || !slices.Equal(said.Args, []string{"status", "--json"}) || said.Home != home || said.Folder != folder {
		t.Fatal(said, err)
	}
}

func TestLiveReadOnlyProbe(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_EXISTING_GRAI") != "1" {
		t.Skip("requires a signed CLI and existing current daemon")
	}
	s := Probe(t.Context())
	t.Log(s.State, s.Message)
	if s.State != "authorization" && s.State != "ready" {
		t.Fatal("unexpected status")
	}
}

func TestSignedHubLifecycle(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_ISOLATED_GRAI") != "1" {
		t.Skip("requires a signed CLI on macOS")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	owner, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(owner, ".local", "bin", "grai")
	if !verified(ctx, original) {
		t.Fatal("missing signed CLI")
	}
	scratch, err := filepath.Abs("../../../ai")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(scratch, 0700); err != nil {
		t.Fatal(err)
	}
	home, err := os.MkdirTemp(scratch, "hub")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(home)
	exe := filepath.Join(home, ".local", "bin", "grai")
	if err := os.MkdirAll(filepath.Dir(exe), 0700); err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, file, 0700); err != nil {
		t.Fatal(err)
	}
	if !verified(ctx, exe) {
		t.Fatal("signature rejected")
	}
	t.Setenv("HOME", home)
	run := func(args ...string) error {
		cmd := cli(ctx, exe, home, args...)
		cmd.Env = append(cmd.Env, "GRAI_KEYSTORE=file", "GRAI_NO_AUTO_UPDATE=1", "GRAI_HOME="+filepath.Join(home, ".grai"))
		return cmd.Run()
	}
	if err := run("daemon"); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := run("stop"); err != nil {
			t.Error(err)
		}
	}()
	var grants []grant
	if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) || grants == nil || len(grants) != 0 {
		t.Fatal("expected an explicit empty array before registration")
	}
	if s := Probe(ctx); s.State != "authorization" {
		t.Fatal(s)
	}
	initial := Connect(ctx, home, quiet)
	if initial.State != "ready" || initial.Count != 0 {
		t.Fatal(initial)
	}
	grants = nil
	if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) || len(grants) != 1 || !authorized(grants) {
		t.Fatal("expected one authorized grant")
	}
	id := grants[0].ID
	if err := run("stop"); err != nil {
		t.Fatal(err)
	}
	restarted := false
	_, _, state := running(home, home, initial.Version, true, func(s *localStatus) bool {
		return readCLI(cli(ctx, exe, home, "status", "--json"), s)
	}, func() bool {
		restarted = true
		return verified(ctx, exe) && run("daemon") == nil
	})
	if state.State != "" || !restarted {
		t.Fatal("restart failed", state)
	}
	if s := Connect(ctx, home, quiet); s.State != "ready" {
		t.Fatal(s)
	}
	grants = nil
	if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) || len(grants) != 1 || grants[0].ID != id {
		t.Fatal("restart replaced the grant")
	}
	if s := Probe(ctx); s.State != "ready" {
		t.Fatal(s)
	}
	client := &Client{}
	if data, err := client.Call(ctx, "list_connections", json.RawMessage("{}")); err != nil || data != "[]" {
		t.Fatal(data, err)
	}
	if err := run("clients", "revoke", "gaterook"); err != nil {
		t.Fatal(err)
	}
	if s := Connect(ctx, home, quiet); s.State != "authorization" {
		t.Fatal(s)
	}
	grants = nil
	if !readCLI(cli(ctx, exe, home, "clients", "list", "--json"), &grants) || len(grants) != 1 || grants[0].ID != id || grants[0].Status != "revoked" {
		t.Fatal("revocation was not retained")
	}
	if data, err := client.Call(ctx, "list_connections", json.RawMessage("{}")); err == nil || data != "" {
		t.Fatal("revocation bypassed")
	}
}
