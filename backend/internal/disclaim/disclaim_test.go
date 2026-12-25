package disclaim

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestProgramsGetNoPermissionOfThisOne(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	// It asks macOS who answers for it, and whether it may click and type in other apps and
	// see the screen. Then it does the same in a session of its own, like the daemon of GRAI
	// and the MCP servers there. These questions change nothing and leave no trace in System
	// Settings, unlike those about the elements of a window.
	const probe = `import ctypes, json, os, subprocess, sys
answers = ctypes.CDLL(None).responsibility_get_pid_responsible_for_pid
services = ctypes.CDLL('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
may = [services.CGPreflightPostEventAccess, services.CGPreflightScreenCaptureAccess]
for ask in may: ask.restype = ctypes.c_bool
print(json.dumps({'Answers': answers(os.getpid()), 'Input': may[0](), 'Screen': may[1]()}), flush=True)
if len(sys.argv) > 1: subprocess.run([sys.executable, '-I', '-c', sys.argv[1]], start_new_session=True)`
	type said struct {
		Answers       int
		Input, Screen bool
	}
	run := func(cmd *exec.Cmd) (list []said) {
		t.Helper()
		out, err := cmd.Output()
		for line := range strings.Lines(string(out)) {
			var s said
			if json.Unmarshal([]byte(line), &s) != nil {
				t.Fatal(line)
			}
			list = append(list, s)
		}
		if err != nil || len(list) != 2 {
			t.Fatal(list, err)
		}
		return list
	}
	args := []string{"-I", "-c", probe, probe}
	t.Log("without this package:", run(exec.CommandContext(t.Context(), "/usr/bin/python3", args...)))
	cmd := Command(t.Context(), "/usr/bin/python3", args...)
	for _, s := range run(cmd) {
		if s.Answers != cmd.Process.Pid {
			t.Error("another program answers for it", s)
		}
		if s.Input || s.Screen {
			t.Error("it has a permission. Check that System Settings allow none to Python itself.", s)
		}
	}
}

func TestProgramKeepsItsPipesAndItsEnd(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a shell")
	}
	var out, problems bytes.Buffer
	cmd := Command(t.Context(), "/bin/sh", "-c", `cat; echo "$1 $NAME" >&2; exit 7`, "sh", "a word")
	cmd.Env, cmd.Stdin, cmd.Stdout, cmd.Stderr = []string{"NAME=value"}, strings.NewReader("input"), &out, &problems
	var exit *exec.ExitError
	if err := cmd.Run(); !errors.As(err, &exit) || exit.ExitCode() != 7 || out.String() != "input" || problems.String() != "a word value\n" {
		t.Fatal(err, out.String(), problems.String())
	}
	if err := Command(t.Context(), "/bin/no-such-program").Run(); err == nil {
		t.Fatal("started nothing")
	}
	// The end of the context reaches the program itself and no process between.
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	cmd = Command(ctx, "/bin/sh", "-c", "echo $$; exec sleep 30")
	pipe, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(pipe).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != strconv.Itoa(cmd.Process.Pid) {
		t.Fatal(line, cmd.Process.Pid, err)
	}
	started := time.Now()
	stop()
	if err := cmd.Wait(); !errors.Is(err, context.Canceled) && !errors.As(err, &exit) || time.Since(started) > 10*time.Second {
		t.Fatal(err)
	}
}
