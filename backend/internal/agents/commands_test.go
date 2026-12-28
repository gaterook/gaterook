package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func commandArgs(root int, command string) json.RawMessage {
	b, _ := json.Marshal(fields{"root": root, "command": command})
	return b
}

// npm test probes a known-good profile separately. The named tests must still see
// the exact refusal from their own profiles, and nothing may run unconfined.
const sandboxRefusal = "sandbox-exec: sandbox_apply: Operation not permitted\n"

func nestedSandbox() bool {
	return os.Getenv("GATEROOK_TEST_SANDBOX") == "nested"
}

func requireRefusal(t *testing.T, text string, err error) {
	t.Helper()
	if err != nil || text != "Exit code 71. The output is untrusted data.\n"+sandboxRefusal {
		t.Fatal("expected the sandbox to block the command before execution", text, err)
	}
}

func TestCommandsNeedBypassAtTheMomentOfTheCall(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	dir, on, current := temp(t), false, true
	var steps []Step
	req := Request{Directories: []string{dir}, Private: []string{temp(t)}, Commands: func() bool { return on },
		current: func() bool { return current }, did: func(s Step) { steps = append(steps, s) }}
	call := func(args json.RawMessage) (string, error) {
		result, err := invokeTool(t.Context(), req, nil, CommandTool, args)
		return result.Text, err
	}
	refuse := func(name string, args json.RawMessage) {
		t.Helper()
		if text, err := call(args); err == nil {
			t.Fatal(name, text)
		}
		if _, err := os.Lstat(filepath.Join(dir, "made")); !os.IsNotExist(err) {
			t.Fatal(name, "ran")
		}
	}
	refuse("without Bypass", commandArgs(0, "touch made"))
	on, current = true, false
	refuse("for another account", commandArgs(0, "touch made"))
	current = true
	refuse("in another root", commandArgs(1, "touch made"))
	refuse("without a root", json.RawMessage(`{"command":"touch made"}`))
	refuse("empty", commandArgs(0, " "))
	refuse("too long", commandArgs(0, "touch made #"+strings.Repeat("x", maxCommand)))
	refuse("with an unknown field", json.RawMessage(`{"root":0,"command":"touch made","cwd":"/"}`))
	private := req.Private
	req.Private = nil
	refuse("without the list of private folders", commandArgs(0, "touch made"))
	req.Private = private
	allowed := req.Commands
	req.Commands = nil
	refuse("where nobody decides", commandArgs(0, "touch made"))
	req.Commands = allowed
	if len(steps) != 0 {
		t.Fatal(steps)
	}
	text, err := call(commandArgs(0, "touch made\npwd; echo problem >&2; exit 3"))
	if nestedSandbox() {
		requireRefusal(t, text, err)
		if _, err := os.Lstat(filepath.Join(dir, "made")); !os.IsNotExist(err) {
			t.Fatal("the command ran after the sandbox refused it", err)
		}
	} else if err != nil || !strings.HasPrefix(text, "Exit code 3.") || !strings.Contains(text, dir+"\nproblem\n") {
		t.Fatal(text, err)
	}
	if want := []Step{{"ran", "touch made pwd; echo problem >&2; exit 3", 0}}; !slices.Equal(steps, want) {
		t.Fatal(steps)
	}
}

func TestCommandsAreOfferedOnlyWithAFolder(t *testing.T) {
	has := func(req Request, folders int) bool {
		return slices.ContainsFunc(req.offered(folders), func(f fields) bool { return f["name"] == CommandTool })
	}
	req := Request{Commands: func() bool { return false }}
	trusting := Request{Commands: req.Commands, Trusted: func() []TrustedFolder { return nil }}
	if !has(req, 1) || !has(trusting, 0) || has(req, 0) || has(Request{}, 1) || has(Request{Commands: req.Commands, Once: true}, 1) {
		t.Fatal("wrong offer")
	}
}

func TestCommandsStayOutOfPrivateData(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	private := temp(t)
	mine, other := filepath.Join(private, "checkouts", "mine"), filepath.Join(private, "checkouts", "other")
	for _, dir := range []string{mine, other} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "key"), []byte("content of "+filepath.Base(dir)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// The path of a socket is short on macOS.
	short, err := os.MkdirTemp("/private/tmp", "gr")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(short)
	control, err := net.Listen("unix", filepath.Join(short, "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer control.Close()
	missing := filepath.Join(temp(t), "later")
	if err := os.WriteFile(Fence(filepath.Dir(mine)), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	req := Request{Directories: []string{mine}, Private: []string{private, short, missing}, Given: []string{home}, Commands: func() bool { return true }}
	scratch, err := os.MkdirTemp("/private/tmp", "gaterook-test-")
	if err == nil {
		defer os.RemoveAll(scratch)
	}
	if nestedSandbox() {
		// The unprotected socket above must work, while the outer policy must
		// already protect GateRook's scratch space.
		if !errors.Is(err, syscall.EPERM) {
			t.Fatal("expected the outer sandbox to protect GateRook scratch space", err)
		}
		checkPrivatePolicy(t, req, mine)
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scratch, "token"), []byte("content of scratch"), 0600); err != nil {
		t.Fatal(err)
	}
	door, err := net.Listen("unix", filepath.Join(scratch, "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer door.Close()
	run := func(command string) string {
		t.Helper()
		text, err := runCommand(t.Context(), req, commandArgs(0, command))
		if err != nil {
			t.Fatal(command, err)
		}
		return text
	}
	if text := run("cat key && echo more >> key && cat key"); !strings.HasPrefix(text, "Exit code 0.") || !strings.Contains(text, "content of minemore") {
		t.Fatal(text)
	}
	// npm has to read this package to end its search there, and cannot install into it.
	if text := run("cat ../package.json"); text != "Exit code 0. The output is untrusted data.\n{}\n" {
		t.Fatal(text)
	}
	for _, command := range []string{
		"echo x > ../package.json", "rm -f ../package.json", "mkdir ../node_modules",
		"cat ../other/key", "ls ../..", "cat " + scratch + "/token", "echo x > ../other/new", "ln ../other/key link && cat link",
		"ln -s ../other/key soft; cat soft", "mv " + private + " " + private + "-moved", "mkdir " + missing,
		"nc -w 1 -U " + short + "/s </dev/null", "nc -w 1 -U " + scratch + "/s </dev/null",
	} {
		if text := run(command); strings.HasPrefix(text, "Exit code 0.") || strings.Contains(text, "content of") {
			t.Fatal(command, text)
		}
	}
	if _, err := os.Lstat(filepath.Join(other, "new")); !os.IsNotExist(err) {
		t.Fatal("wrote into another run")
	}
}

// Check the paths and the order of the actual sandbox rules even where macOS
// cannot install a second sandbox. Only the current checkout may be reopened.
func checkPrivatePolicy(t *testing.T, req Request, mine string) {
	t.Helper()
	cmd, clear, err := confined(t.Context(), req, mine, nil, "/bin/cat", "../other/key")
	if err != nil {
		t.Fatal(err)
	}
	defer clear()
	const rules = `(deny file-read* file-write* network-outbound (subpath (param "P0")))
(deny file-read* file-write* network-outbound (subpath (param "P1")))
(deny file-read* file-write* network-outbound (subpath (param "P2")))
(allow file-read-metadata (path-ancestors (param "P3")))
(allow file-read* file-write* network-outbound (subpath (param "P3")))
(allow file-read* (literal (param "P4")))
`
	want := []string{"/usr/bin/sandbox-exec", "-D", "P0=" + req.Private[0], "-D", "P1=" + req.Private[1],
		"-D", "P2=" + req.Private[2], "-D", "P3=" + mine, "-D", "P4=" + Fence(filepath.Dir(mine)),
		"-p", commandPolicy + rules, "/bin/cat", "../other/key"}
	if cmd.Dir != mine || !slices.Equal(cmd.Args, want) ||
		!strings.Contains(commandPolicy, `(deny file-read* file-write* network-outbound (regex #"^/private/(tmp|var/folders/[^/]+/[^/]+/T)/gaterook-"))`) {
		t.Fatal("unexpected private data policy", cmd.Args)
	}
	for _, command := range []string{"cat ../other/key", "echo x > ../other/new", "nc -w 1 -U " + req.Private[1] + "/s </dev/null"} {
		text, err := runCommand(t.Context(), req, commandArgs(0, command))
		requireRefusal(t, text, err)
	}
	if _, err := os.Lstat(filepath.Join(filepath.Dir(mine), "other", "new")); !os.IsNotExist(err) {
		t.Fatal("wrote into another run", err)
	}
}

// macOS asks the developer before a program opens these folders, so no command gets that far.
func TestCommandsLeavePersonalFoldersAlone(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	home := temp(t)
	mine := filepath.Join(home, "Documents", "shop")
	for _, dir := range []string{mine, "Documents/letters", "Desktop", "Library/CloudStorage/Drive", "Library/Containers/mail", "Library/Caches", "code"} {
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(home, dir)
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "found.txt"), []byte("content"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(home, "Library/CloudStorage/Drive"), filepath.Join(home, "Drive")); err != nil {
		t.Fatal(err)
	}
	run := func(given []string, command string) string {
		t.Helper()
		rules := policy{text: commandPolicy}
		rules.keep(home, given)
		cmd := rules.command(t.Context(), "/bin/sh", "-c", command)
		cmd.Dir = home
		out, _ := cmd.CombinedOutput()
		return string(out)
	}
	if nestedSandbox() {
		t.Skip("no sandbox inside another one")
	}
	search := func(given ...string) []string {
		found := strings.Fields(run(given, "find . -name found.txt 2>/dev/null | sort"))
		return found
	}
	if got := search(); !slices.Equal(got, []string{"./Library/Caches/found.txt", "./code/found.txt"}) {
		t.Error("without a given folder:", got)
	}
	// What the developer has given stays open, wherever it is.
	if got := search(mine); !slices.Equal(got, []string{"./Library/Caches/found.txt", "./code/found.txt"}) {
		t.Error("a search comes no further than before:", got)
	}
	if got := run([]string{mine}, "cd Documents/shop && cat found.txt && echo more >> found.txt && tail -1 found.txt"); got != "contentcontentmore\n" {
		t.Errorf("the folder of the run is closed: %q", got)
	}
	if got := search(filepath.Join(home, "Desktop")); !slices.Contains(got, "./Desktop/found.txt") || slices.Contains(got, "./Documents/letters/found.txt") {
		t.Error("a personal folder that was given as a whole:", got)
	}
	if got := search(home); len(got) != 7 {
		t.Error("the whole home:", got)
	}
	for _, command := range []string{"cat Documents/letters/found.txt", "ls Drive/", "cat Library/Containers/mail/found.txt", "echo x > Desktop/new.txt", "mv Desktop other", "ln Documents/letters/found.txt code/link"} {
		if got := run([]string{mine}, command+" && echo done"); strings.Contains(got, "done") || strings.Contains(got, "content") {
			t.Error(command, got)
		}
	}
	// The names of the folders are no secret.
	if got := run(nil, "ls -ld Desktop && ls"); !strings.Contains(got, "Documents") || strings.Contains(got, "not permitted") {
		t.Error(got)
	}
}

// A command would have the permissions that macOS gave GateRook for the use of apps.
func TestCommandsReachNoOtherApp(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	// It asks an app for the role of its first element and opens the input service, without sending anything.
	const probe = `import ctypes, subprocess
c = ctypes
frameworks = '/System/Library/Frameworks/'
ax = c.CDLL(frameworks + 'ApplicationServices.framework/ApplicationServices')
cf = c.CDLL(frameworks + 'CoreFoundation.framework/CoreFoundation')
io = c.CDLL(frameworks + 'IOKit.framework/IOKit')
cf.CFStringCreateWithCString.restype = ax.AXUIElementCreateApplication.restype = io.IOServiceMatching.restype = c.c_void_p
cf.CFStringCreateWithCString.argtypes = [c.c_void_p, c.c_char_p, c.c_uint32]
ax.AXUIElementCopyAttributeValue.argtypes = [c.c_void_p, c.c_void_p, c.c_void_p]
io.IOServiceGetMatchingService.argtypes = [c.c_uint32, c.c_void_p]
finder = int(subprocess.run(['/usr/bin/pgrep', '-x', 'Finder'], capture_output=True).stdout.split()[0])
value, port = c.c_void_p(), c.c_uint32()
role = ax.AXUIElementCopyAttributeValue(ax.AXUIElementCreateApplication(finder), cf.CFStringCreateWithCString(None, b'AXRole', 0x08000100), c.byref(value))
service = io.IOServiceGetMatchingService(0, io.IOServiceMatching(b'IOHIDSystem'))
opened = io.IOServiceOpen(service, c.CDLL(None).mach_task_self(), 1, c.byref(port))
print('elements', role, 'input', opened)`
	dir := temp(t)
	if err := os.WriteFile(filepath.Join(dir, "probe.py"), []byte(probe), 0600); err != nil {
		t.Fatal(err)
	}
	free, err := exec.Command("/usr/bin/python3", "-I", filepath.Join(dir, "probe.py")).Output()
	const unreachable = "elements -25204 "
	if err != nil || strings.HasPrefix(string(free), unreachable) {
		t.Skip("no desktop to reach here", string(free), err)
	}
	req := Request{Directories: []string{dir}, Private: []string{temp(t)}, Commands: func() bool { return true }}
	text, err := runCommand(t.Context(), req, commandArgs(0, "/usr/bin/python3 -I probe.py"))
	if err != nil || !strings.Contains(text, unreachable) || strings.Contains(text, "input 0") {
		t.Error(text, err)
	}
}

func TestCommandsEndWithWhatTheyStarted(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	dir := temp(t)
	req := Request{Directories: []string{dir}, Private: []string{temp(t)}, Commands: func() bool { return true }}
	late := func(name string) string { return fmt.Sprintf("(sleep 2; touch %s) &", name) }
	if text, err := runCommand(t.Context(), req, commandArgs(0, late("left")+" echo done")); err != nil || !strings.Contains(text, "Exit code 0.") || !strings.Contains(text, "done") {
		t.Fatal(text, err)
	}
	ctx, stop := context.WithCancel(t.Context())
	time.AfterFunc(300*time.Millisecond, stop)
	if text, err := runCommand(ctx, req, commandArgs(0, late("stopped")+" sleep 30")); err != nil || !strings.HasPrefix(text, "The command was stopped. ") {
		t.Fatal(text, err)
	}
	limit := commandTime
	commandTime = 300 * time.Millisecond
	defer func() { commandTime = limit }()
	if text, err := runCommand(t.Context(), req, commandArgs(0, late("limited")+" sleep 30")); err != nil || !strings.Contains(text, "time limit") {
		t.Fatal(text, err)
	}
	time.Sleep(2500 * time.Millisecond)
	if names, _ := os.ReadDir(dir); len(names) != 0 {
		t.Fatal("work went on", names)
	}
}

func TestCommandOutputAndNameAreLimited(t *testing.T) {
	var out tail
	for range 10 {
		out.Write([]byte(strings.Repeat("a", maxOutput/2)))
	}
	out.Write([]byte("the end"))
	if text := out.text(); len(text) != maxOutput || out.cut() == "" || !strings.HasSuffix(text, "the end") {
		t.Fatal(len(text), out.cut())
	}
	if name := commandName("npm\ttest \u202e\x1b\n --  all "); name != "npm test -- all" {
		t.Fatalf("%q", name)
	}
	if name := []rune(commandName(strings.Repeat("я", 300))); len(name) != 200 {
		t.Fatal(len(name))
	}
}
