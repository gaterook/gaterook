package agents

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// cursorSettings is what each start of Cursor writes: the account with the
// chosen team, and the time.
func cursorSettings(team, started int) string {
	return fmt.Sprintf(`{"authInfo":{"email":"dev@example.com","userId":7,"activeTeamId":%d},"privacyCache":{"updatedAt":%d}}`, team, started)
}

// replaced writes a file the way the apps do, as a new one.
func replaced(t *testing.T, path, text string) {
	t.Helper()
	if os.WriteFile(path+".new", []byte(text), 0600) != nil || os.Rename(path+".new", path) != nil {
		t.Fatal("cannot replace", path)
	}
}

// signedInProfile makes a profile with a made-up login. It also returns the
// files that the runner answers from about its account, the login first.
func signedInProfile(t *testing.T, id string, cli bool) (string, []string) {
	t.Helper()
	home, dir := temp(t), filepath.Join(temp(t), id)
	t.Setenv("HOME", home)
	if cli {
		dir = CLIProfile(dir)
	}
	files := []string{filepath.Join(dir, map[string]string{"cursor": ".cursor/auth.json", "copilot": ".copilot/config.json", "antigravity": antigravityAuth}[id])}
	if cli {
		files[0] = filepath.Join(home, map[string]string{"cursor": "Library/Keychains/login.keychain-db", "antigravity": antigravityAuth}[id])
	}
	if id == "cursor" {
		files = append(files, filepath.Join(dir, ".cursor/cli-config.json"))
	}
	for _, path := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("one"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if id == "cursor" {
		replaced(t, files[1], cursorSettings(1, 1))
	}
	return dir, files
}

func TestLoginStateFollowsTheLogin(t *testing.T) {
	for _, tc := range []struct {
		id      string
		cli     bool
		foreign string
	}{
		{"cursor", false, ".cursor/mcp.json"},
		{"cursor", true, ".cursor/hooks.json"},
		{"copilot", false, ".copilot/mcp-config.json"},
		{"antigravity", false, ".gemini/GEMINI.md"},
		{"antigravity", true, ".gemini/extensions"},
	} {
		t.Run(fmt.Sprintf("%s, the login of the CLI: %v", tc.id, tc.cli), func(t *testing.T) {
			dir, files := signedInProfile(t, tc.id, tc.cli)
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			p, began := providers[tc.id], time.Unix(1_800_000_000, 0)
			state := func() string { return p.loginState(dir, began) }
			known := state()
			if known == "" || state() != known || p.loginState(dir, began.Add(299*time.Second)) != known {
				t.Fatal("the same login needs another question")
			}
			if later := p.loginState(dir, began.Add(5*time.Minute)); later == "" || later == known {
				t.Fatal("an answer counts for more than five minutes")
			}
			type step struct {
				name    string
				change  func()
				noticed bool
			}
			// Copilot writes its login again at each start. The others do so only
			// for another one, and GateRook doesn't read theirs.
			byFile := tc.id != "copilot"
			steps := []step{
				{"other bytes with the old size and time", func() { flipped(t, files[0]) }, true},
				{"the same bytes in another file", func() {
					same, err := os.ReadFile(files[0])
					must(err)
					replaced(t, files[0], string(same))
				}, byFile},
				{"other permissions", func() { must(os.Chmod(files[0], 0400)) }, byFile},
			}
			if tc.id == "cursor" {
				steps = append(steps,
					step{"a later start of the app", func() { replaced(t, files[1], cursorSettings(1, 2)) }, false},
					step{"another team", func() { replaced(t, files[1], cursorSettings(2, 2)) }, true},
					step{"settings without an account", func() { replaced(t, files[1], `{"privacyCache":{}}`) }, true})
			}
			for _, step := range steps {
				before := state()
				step.change()
				if after := state(); after == "" || (after != before) != step.noticed {
					t.Errorf("%s: another state %v, a state %v", step.name, after != before, after != "")
				}
			}
			if tc.id == "cursor" {
				replaced(t, files[1], "{")
				if state() != "" {
					t.Error("settings that cannot be read have a state")
				}
				replaced(t, files[1], cursorSettings(1, 1))
			}
			must(os.WriteFile(filepath.Join(dir, tc.foreign), nil, 0600))
			if state() != "" {
				t.Error("a profile with other configuration has a state")
			}
			must(os.Remove(filepath.Join(dir, tc.foreign)))
			must(os.Chmod(files[0], 0666))
			if state() != "" {
				t.Error("a login that others can replace has a state")
			}
			must(os.Chmod(files[0], 0600))
			if !tc.cli {
				must(os.Rename(files[0], files[0]+".real"))
				must(os.Symlink(files[0]+".real", files[0]))
				if state() != "" {
					t.Error("a link in place of the login has a state")
				}
				must(os.Rename(files[0]+".real", files[0]))
			}
			for _, path := range files {
				must(os.Rename(path, path+".gone"))
				if state() != "" {
					t.Error("has a state without", filepath.Base(path))
				}
				must(os.Rename(path+".gone", path))
			}
			if state() == "" {
				t.Error("the login is back without a state")
			}
		})
	}
}

func TestRunnerIsAskedOnlyAboutAnotherLogin(t *testing.T) {
	dir, files := signedInProfile(t, "cursor", false)
	synctest.Test(t, func(t *testing.T) {
		p, asked, answer, meanwhile := providers["cursor"], 0, true, func() {}
		same := p.current(t.Context(), dir, p.loginState(dir, time.Now()), func() bool {
			asked++
			meanwhile()
			return answer
		})
		for _, step := range []struct {
			name   string
			change func()
			ok     bool
			asked  int
		}{
			{"the login the turn began with", func() {}, true, 0},
			{"another login of the account", func() { flipped(t, files[0]) }, true, 1},
			{"another team of the account", func() { replaced(t, files[1], cursorSettings(2, 1)) }, true, 1},
			{"the start of the app for this message", func() { replaced(t, files[1], cursorSettings(2, 2)) }, true, 0},
			{"almost five minutes later", func() { time.Sleep(299 * time.Second) }, true, 0},
			{"five minutes later", func() { time.Sleep(time.Second) }, true, 1},
			{"another login while the runner answers", func() {
				flipped(t, files[0])
				meanwhile = func() { flipped(t, files[0]); meanwhile = func() {} }
			}, true, 2},
			{"another account", func() { flipped(t, files[0]); answer = false }, false, 2},
			{"the account is back", func() { answer = true }, true, 1},
			{"signed out", func() {
				if err := os.Remove(files[0]); err != nil {
					t.Fatal(err)
				}
				answer = false
			}, false, 2},
			// Nothing tells whether this login is still the same.
			{"a login the runner keeps elsewhere", func() { answer = true }, true, 2},
		} {
			asked = 0
			step.change()
			if first, second := same(), same(); first != step.ok || second != step.ok || asked != step.asked {
				t.Errorf("%s: %v and %v after %d questions", step.name, first, second, asked)
			}
		}
	})
}

func TestCallersAtTheSameTimeAskOnce(t *testing.T) {
	dir, files := signedInProfile(t, "copilot", false)
	synctest.Test(t, func(t *testing.T) {
		p, asked := providers["copilot"], 0
		ctx, stop := context.WithCancel(t.Context())
		known := p.loginState(dir, time.Now())
		flipped(t, files[0])
		same := p.current(ctx, dir, known, func() bool {
			asked++
			time.Sleep(time.Second)
			return true
		})
		answers := make(chan bool, 6)
		for range cap(answers) {
			go func() { answers <- same() }()
		}
		for range cap(answers) {
			if !<-answers {
				t.Error("a confirmed account was refused")
			}
		}
		stop()
		if asked != 1 || same() {
			t.Error("expected one question and no answer after the end:", asked)
		}
	})
}

// A tool can run for minutes. Its result goes to the account that asked for it.
func TestToolResultStaysHereAfterALoginChange(t *testing.T) {
	for _, tc := range []struct {
		name, id, login string
		asked           int
	}{
		{"cursor, nothing changed", "cursor", "", 0},
		{"cursor, same account", "cursor", "one", 1},
		{"cursor, another account", "cursor", "two", 1},
		{"copilot, the same login written again", "copilot", "one", 0},
		{"copilot, same account", "copilot", "one more", 1},
		{"copilot, another account", "copilot", "two", 1},
		{"antigravity, same account", "antigravity", "one", 1},
		{"antigravity, another account", "antigravity", "two", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir, files := signedInProfile(t, tc.id, false)
			var log report
			req := log.request(func(context.Context, string, json.RawMessage) (string, error) {
				if tc.login == "" {
					return "private rows", nil
				}
				return "private rows", os.WriteFile(files[0], []byte(tc.login), 0600)
			})
			p, asked := providers[tc.id], 0
			req.current = p.current(t.Context(), dir, p.loginState(dir, time.Now()), func() bool {
				asked++
				who, err := os.ReadFile(files[0])
				return err == nil && strings.HasPrefix(string(who), "one")
			})
			b, _, err := openBridge(t.Context(), req, nil)
			if err != nil {
				t.Fatal(err)
			}
			post := func(id int, body string) (int, string) {
				w := httptest.NewRecorder()
				b.ServeHTTP(w, httptest.NewRequest("POST", b.endpoint(), strings.NewReader(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,%s}`, id, body))))
				return w.Code, w.Body.String()
			}
			post(1, `"method":"initialize","params":{"protocolVersion":"2025-06-18"}`)
			post(2, `"method":"tools/list"`)
			const rows = `"method":"tools/call","params":{"name":"call_tool","arguments":{"tool":"rows"}}`
			code, body := post(3, rows)
			if released := strings.Contains(body, "private rows"); released != (tc.login != "two") || !released && code != 403 || asked != tc.asked {
				t.Fatal(released, code, "after", asked, "questions")
			}
			if tc.login == "two" {
				if code, _ := post(4, rows); code != 403 || len(log.main) != 1 {
					t.Fatal("ran a tool for another account", code, log.main)
				}
			}
		})
	}
}

// Cursor works only in a folder it trusts, so that has to be an empty one.
func TestCursorTrustsOnlyItsEmptyFolder(t *testing.T) {
	p, dir := providers["cursor"], temp(t)
	if !slices.Contains(p.args, "--trust") || slices.ContainsFunc(p.args, func(arg string) bool {
		return slices.Contains([]string{"-f", "--force", "--yolo", "--approve-mcps"}, arg)
	}) {
		t.Fatal("trusts nothing or too much", p.args)
	}
	projects := filepath.Join(dir, ".cursor/projects")
	marked := func(name string) string {
		mark := filepath.Join(projects, name, ".workspace-trusted")
		if os.MkdirAll(filepath.Dir(mark), 0700) != nil || os.WriteFile(mark, nil, 0600) != nil {
			t.Fatal("cannot mark a folder")
		}
		return mark
	}
	gone := func(path string) bool { _, err := os.Lstat(path); return os.IsNotExist(err) }
	for _, kept := range []string{"", "agent-tools"} {
		path, remove, err := p.scratch(dir)
		if err != nil {
			t.Fatal(err)
		}
		info, _ := os.Stat(path)
		if inside, err := os.ReadDir(path); err != nil || len(inside) != 0 || info.Mode().Perm() != 0700 {
			t.Fatal("starts in a folder of others", inside, info.Mode())
		}
		mark, other := marked("private-tmp-"+filepath.Base(path)), marked("another")
		if kept != "" {
			if err := os.Mkdir(filepath.Join(filepath.Dir(mark), kept), 0700); err != nil {
				t.Fatal(err)
			}
		}
		remove()
		if !gone(path) || !gone(mark) || gone(filepath.Dir(mark)) != (kept == "") || gone(other) {
			t.Error("kept", kept, "left the folder or its mark, or removed something else")
		}
	}
}
