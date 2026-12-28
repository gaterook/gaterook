package agents

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCodexNeedsItsToolHost(t *testing.T) {
	dir := temp(t)
	host := filepath.Join(dir, "codex-code-mode-host")
	refuse := func(name string) {
		t.Helper()
		if got, err := codexHost(t.Context(), filepath.Join(dir, "codex")); got != "" || !errors.Is(err, noToolHost) {
			t.Fatal(name, got, err)
		}
	}
	refuse("missing")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}
	refuse("not signed by the provider")
	if err := os.Remove(host); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/bin/ls", host); err != nil {
		t.Fatal(err)
	}
	refuse("a link to another program")

	profile := filepath.Join(dir, "profile")
	if err := os.Mkdir(profile, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profile, "auth.json"), []byte(`{"tokens":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	app := inspectCodexProfile(t.Context(), App{ID: "codex", Installed: true}, filepath.Join(dir, "codex"), profile, CachedModels{})
	if app.Ready || app.CanSignIn || app.RunnerIssue != "protocol" || app.Reason != noToolHost.Error() {
		t.Fatal("not known as an unusable CLI", app.RunnerIssue, app.Reason)
	}
}

// Only the tool host starts, and it stays in the sandbox of Codex.
func TestToolHostSandbox(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("requires macOS sandbox")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if exe, err = filepath.EvalSymlinks(exe); err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	work, other := temp(t), temp(t)
	host, neighbor := filepath.Join(other, "host"), filepath.Join(other, "neighbor")
	for _, path := range []string{host, neighbor} {
		if err := os.WriteFile(path, program, 0700); err != nil {
			t.Fatal(err)
		}
	}
	// Even when the kernel refuses nesting, check the list of executable
	// grants. Nothing next to the host gets permission through its directory.
	nested := nestedSandbox()
	if nested {
		var grants []string
		for line := range strings.Lines(profile + toolHost) {
			if strings.Contains(line, "process-exec") || strings.Contains(line, "process-fork") || strings.Contains(line, `"HOST"`) {
				grants = append(grants, strings.TrimSpace(line))
			}
		}
		want := []string{`(allow process-exec (literal (param "BINARY")))`, "(allow process-fork)",
			`(allow process-exec (literal (param "HOST")))`, `(allow file-read* file-map-executable (literal (param "HOST")))`}
		if !strings.Contains(profile, "(deny default)") || !slices.Equal(grants, want) {
			t.Fatal("unexpected tool host grants", grants)
		}
	}
	run := func(policy string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), "/usr/bin/sandbox-exec", "-D", "PROFILE="+work, "-D", "WORK="+work, "-D", "BINARY="+exe, "-D", "HOST="+host,
			"-p", fmt.Sprintf(profile, 1)+policy, exe, "-test.run=^TestToolHostSandboxHelper$")
		cmd.Dir = work
		cmd.Env = []string{"HOME=" + work, "GATEROOK_TEST_HOST=" + host, "GORACE=atexit_sleep_ms=0"}
		out, err := cmd.CombinedOutput()
		switch {
		case nested:
			if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 71 || string(out) != sandboxRefusal {
				t.Fatalf("expected refusal before starting the tool host: %v %s", err, out)
			}
		case policy == toolHost && err != nil:
			t.Fatalf("could not start the tool host: %v %s", err, out)
		case policy == "" && err == nil:
			t.Fatal("another AI app can start programs")
		}
	}
	run(toolHost)
	run("")
}

func TestToolHostSandboxHelper(t *testing.T) {
	host, started := os.Getenv("GATEROOK_TEST_HOST"), os.Getenv("GATEROOK_TEST_STARTED")
	if host == "" {
		return
	}
	neighbor := filepath.Join(filepath.Dir(host), "neighbor")
	if _, err := os.ReadFile(neighbor); err == nil {
		t.Fatal("reads files outside")
	}
	for _, program := range []string{"/bin/ls", "/bin/sh", neighbor} {
		if err := exec.Command(program, "-c", "exit").Run(); err == nil || errors.As(err, new(*exec.ExitError)) {
			t.Fatal("started", program, err)
		}
	}
	if started != "" {
		return
	}
	cmd := exec.Command(host, "-test.run=^TestToolHostSandboxHelper$")
	cmd.Env = append(os.Environ(), "GATEROOK_TEST_STARTED=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("the tool host: %v %s", err, out)
	}
}

// signedCodexTurn runs a turn of the signed Codex. A stand-in for the model reads what
// the model would get and returns what the model would add, so this needs no
// account and nothing leaves the computer.
func signedCodexTurn(ctx context.Context, t *testing.T, req Request, emit func(Event), model func(input string) fields) error {
	t.Helper()
	if os.Getenv("GATEROOK_TEST_CODEX") != "1" {
		t.Skip("requires a signed local Codex installation")
	}
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second+longCall)
	t.Cleanup(cancel)
	exe, err := verifiedCodex(ctx)
	if err != nil {
		t.Fatal(err)
	}
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var ask struct{ Input json.RawMessage }
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&ask) != nil {
			w.WriteHeader(404)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(kind string, v fields) {
			v["type"] = kind
			b, _ := json.Marshal(v)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, b)
		}
		send("response.created", fields{"response": fields{"id": "resp"}})
		send("response.output_item.done", fields{"item": model(string(ask.Input))})
		send("response.completed", fields{"response": fields{"id": "resp", "usage": fields{"input_tokens": 10, "output_tokens": 1, "total_tokens": 11}}})
	}))
	defer stub.Close()
	running, stop := context.WithCancel(ctx)
	defer stop()
	dir := cmp.Or(req.Profile, temp(t))
	cmd, err := sandbox(running, exe, dir)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Args[slices.Index(cmd.Args, "-p")+1] += fmt.Sprintf("(allow network-outbound (remote ip \"localhost:%d\"))\n", stub.Listener.Addr().(*net.TCPAddr).Port)
	cmd.Args = append(cmd.Args, "--enable", "code_mode_only", "--enable", "multi_agent_v2", "-c", `model="stub"`, "-c", `model_provider="stub"`,
		"-c", `model_providers.stub={name="Stub", base_url="`+stub.URL+`/v1", wire_api="responses"}`)
	cmd.Env = append(cmd.Env, "NO_PROXY=127.0.0.1")
	s, err := connect(cmd, stop, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	req.Agent, req.Profile, req.Private = "codex", dir, []string{dir}
	files, err := openRoots(req)
	if err != nil {
		t.Fatal(err)
	}
	defer files.close()
	return s.run(ctx, req, files, "key", emit)
}

func codexScript(call, script string) fields {
	return fields{"type": "custom_tool_call", "call_id": call, "name": "exec", "input": script}
}

func codexFunction(space, name string, args any) fields {
	b, _ := json.Marshal(args)
	call := fields{"type": "function_call", "call_id": name, "name": name, "arguments": string(b)}
	if space != "" {
		call["namespace"] = space
	}
	return call
}

func codexText(text string) fields {
	return fields{"type": "message", "role": "assistant", "id": "msg", "content": []fields{{"type": "output_text", "text": text}}}
}

// codexOutput is what the model got back for one of its calls.
func codexOutput(input, call string) string {
	var items []struct {
		CallID string `json:"call_id"`
		Output json.RawMessage
	}
	json.Unmarshal([]byte(input), &items)
	for _, item := range items {
		if item.CallID == call && len(item.Output) > 0 {
			return string(item.Output)
		}
	}
	return ""
}

func TestCodexReachesItsTools(t *testing.T) {
	dir, trusted := temp(t), temp(t)
	for path, text := range map[string]string{filepath.Join(dir, "a.txt"): "in the run", filepath.Join(trusted, "b.txt"): "in the trusted folder"} {
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var picture bytes.Buffer
	if err := jpeg.Encode(&picture, image.NewGray(image.Rect(0, 0, 8, 8)), nil); err != nil {
		t.Fatal(err)
	}
	var log report
	var asked []Question
	req := log.request(func(_ context.Context, _ string, args json.RawMessage) (string, error) {
		return "rows of " + string(args), nil
	})
	req.Directories, req.opened, req.Confirm = []string{dir}, new(openedFolders), allowed
	defer req.opened.close()
	req.Commands = func() bool { return false }
	req.Trusted = func() []TrustedFolder {
		return []TrustedFolder{{ID: "t", Name: "Trusted", Place: func(context.Context) (string, error) { return trusted, nil }}}
	}
	req.Sites = func(context.Context, SiteAction) (BrowserResult, error) {
		return BrowserResult{Text: "a page", JPEG: base64.StdEncoding.EncodeToString(picture.Bytes())}, nil
	}
	req.Ask = func(_ context.Context, list []Question) (map[string]string, error) {
		asked = append(asked, list...)
		return map[string]string{list[0].ID: "Second"}, nil
	}
	var last string
	err := signedCodexTurn(t.Context(), t, req, log.emit, func(input string) fields {
		last = input
		switch {
		case codexOutput(input, "read") == "":
			return codexScript("read", `const all = await Promise.all([
				tools.workspace_list({root: 0, path: "."}), tools.workspace_read({root: 0, path: "a.txt"}),
				tools.workspace_trusted({action: "folders"}), tools.workspace_trusted({action: "read", folder: "t", path: "b.txt"}),
				tools.call_tool({connection: "db", tool: "one", arguments: {}}), tools.call_tool({connection: "db", tool: "two", arguments: {}})]);
				text(all.join("\n"))`)
		case codexOutput(input, "write") == "":
			return codexScript("write", `text(await tools.workspace_write({root: 0, path: "new.txt", text: "written", revision: "new"}));
				text(await tools.workspace_trusted({action: "write", folder: "t", path: "new.txt", text: "written there", revision: "new"}));
				text(await tools.workspace_write({root: 0, path: ".env", text: "x", revision: "new"}));
				text(await tools.workspace_command({root: 0, command: "touch made"}));
				text(typeof require + typeof process + typeof fetch)`)
		case codexOutput(input, "look") == "":
			return codexScript("look", `const lines = (await tools.workspace_browser({action: "screenshot"})).split("\n");
				image(lines.pop()); text(lines.join("\n"))`)
		case codexOutput(input, "request_user_input") == "":
			option := func(label string) fields { return fields{"label": label, "description": label} }
			return codexFunction("", "request_user_input", fields{"questions": []fields{{"id": "q", "header": "Pick", "question": "Which one?", "options": []fields{option("First"), option("Second")}}}})
		}
		return codexText("Done.")
	})
	if err != nil {
		t.Fatal(err, log.main, last)
	}
	for call, parts := range map[string][]string{
		"read":               {"a.txt", "in the run", "Trusted", "in the trusted folder", "one", "two"},
		"write":              {"Saved.", refused.Error(), commandsOff.Error(), "undefinedundefinedundefined"},
		"look":               {`"input_image"`, "data:image/", "a page"},
		"request_user_input": {"Second"},
	} {
		got := codexOutput(last, call)
		for _, part := range parts {
			if !strings.Contains(got, part) {
				t.Errorf("%s: no %q in %s", call, part, got)
			}
		}
	}
	for path, want := range map[string]string{filepath.Join(dir, "new.txt"): "written", filepath.Join(trusted, "new.txt"): "written there"} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Error(path, string(got), err)
		}
	}
	for _, name := range []string{".env", "made"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Error("made", name)
		}
	}
	if len(asked) != 1 || asked[0].Title != "Which one?" || !slices.Equal(asked[0].Options, []string{"First", "Second"}) {
		t.Error(asked)
	}
}

// A script goes on in the background when a decision takes long. The model waits
// for it, and a question that nobody waits for any more goes away.
func TestCodexWaitsForTheDeveloper(t *testing.T) {
	const script = `// @exec: {"yield_time_ms": 300}
		text(await tools.workspace_write({root: 0, path: "new.txt", text: "written", revision: "new"}))`
	cell := regexp.MustCompile(`cell ID ([\w-]+)`)
	dir := temp(t)
	var log report
	req := log.request(nil)
	req.Directories = []string{dir}
	req.Confirm = func(context.Context, Edit) bool { time.Sleep(time.Second); return true }
	var last string
	if err := signedCodexTurn(t.Context(), t, req, log.emit, func(input string) fields {
		last = input
		if codexOutput(input, "write") == "" {
			return codexScript("write", script)
		}
		if codexOutput(input, "wait") == "" {
			return codexFunction("", "wait", fields{"cell_id": cell.FindStringSubmatch(codexOutput(input, "write"))[1], "yield_time_ms": 20000})
		}
		return codexText("Done.")
	}); err != nil || !strings.Contains(codexOutput(last, "wait"), "Saved.") {
		t.Fatal(err, last)
	}
	withdrawn := false
	req.Directories = []string{temp(t)}
	req.Confirm = func(ctx context.Context, _ Edit) bool { <-ctx.Done(); withdrawn = true; return true }
	if err := signedCodexTurn(t.Context(), t, req, log.emit, func(input string) fields {
		if codexOutput(input, "write") == "" {
			return codexScript("write", script)
		}
		return codexText("Done.")
	}); err != nil || !withdrawn {
		t.Fatal(err, withdrawn)
	}
	if names, _ := os.ReadDir(req.Directories[0]); len(names) != 0 {
		t.Fatal("changed a file after the turn")
	}
}

func TestCodexSubagentsReachTheTools(t *testing.T) {
	var log report
	req := log.request(func(context.Context, string, json.RawMessage) (string, error) { return "three rows", nil })
	req.Prompt = "Ask a subagent"
	if err := signedCodexTurn(t.Context(), t, req, log.emit, func(input string) fields {
		switch helper := !strings.Contains(input, req.Prompt); {
		case helper && codexOutput(input, "count") == "":
			return codexScript("count", `text(await tools.call_tool({connection: "db", tool: "rows", arguments: {}}))`)
		case helper:
			return codexText("There are " + codexOutput(input, "count"))
		case codexOutput(input, "spawn_agent") == "":
			return codexFunction("collaboration", "spawn_agent", fields{"task_name": "count_rows", "message": "Count the rows", "fork_turns": "none"})
		case codexOutput(input, "wait_agent") == "":
			return codexFunction("collaboration", "wait_agent", fields{"timeout_ms": 10000})
		}
		return codexText("Done.")
	}); err != nil {
		t.Fatal(err, log.main)
	}
	if row := log.row(t, "Count rows", "finished"); row.Count != 1 || !strings.Contains(row.Answer, "three rows") {
		t.Fatal(row)
	}
}

func TestCodexTakesItsToolHostAlong(t *testing.T) {
	children := func(pid int) []int {
		var list []int
		out, _ := exec.Command("/usr/bin/pgrep", "-P", strconv.Itoa(pid)).Output()
		for name := range strings.FieldsSeq(string(out)) {
			if n, err := strconv.Atoi(name); err == nil {
				list = append(list, n)
			}
		}
		return list
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	var hosts []int
	var log report
	err := signedCodexTurn(ctx, t, log.request(nil), log.emit, func(input string) fields {
		go func() {
			defer stop()
			for range 200 {
				for _, codex := range children(os.Getpid()) {
					hosts = append(hosts, children(codex)...)
				}
				if len(hosts) > 0 {
					return
				}
				time.Sleep(20 * time.Millisecond)
			}
		}()
		return codexScript("endless", "while (true) {}")
	})
	if err == nil || len(hosts) != 1 {
		t.Fatal(err, hosts)
	}
	for range 100 {
		if exec.Command("/bin/kill", "-0", strconv.Itoa(hosts[0])).Run() != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	exec.Command("/bin/kill", "-9", strconv.Itoa(hosts[0])).Run()
	t.Fatal("the tool host outlived Codex")
}
