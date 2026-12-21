package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/store"
)

func syntheticAccess(t *testing.T) (*Service, *turn, context.Context) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(root, "synthetic", make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	live := &turn{cancel: cancel}
	s := &Service{DB: db, turns: map[string]*turn{"run": live}}
	st := state{Bindings: map[string]string{"codex": "fixture-account"}, Connected: map[string]bool{"codex": true}, Runs: []run{{summary: summary{ID: "run", Agent: "codex", Status: "Running"}, Binding: "fixture-account", Session: "verified"}}}
	if err := db.Put("state", 0, st); err != nil {
		t.Fatal(err)
	}
	live.personal.bind(ctx, fmt.Sprintf("%x", sha256.Sum256([]byte("verified"))), func() bool { return true })
	return s, live, ctx
}

func invoke(s *Service, method string, p map[string]any) (any, error) {
	raw, _ := json.Marshal(p)
	return s.personal("private.access."+method, raw)
}
func leaseForTest(t *testing.T, s *Service, kind string) map[string]any {
	t.Helper()
	return grantForTest(t, s, kind, false)
}
func grantForTest(t *testing.T, s *Service, kind string, input bool) map[string]any {
	t.Helper()
	p := map[string]any{"id": "run"}
	value, e := invoke(s, "inspect", p)
	if e != nil {
		t.Fatal(e)
	}
	p["generation"] = value.(map[string]string)["generation"]
	p["expires"] = time.Now().Add(time.Minute).UnixMilli()
	p["kind"] = kind
	if input {
		p["input"] = true
	}
	value, e = invoke(s, "arm", p)
	delete(p, "input")
	if e != nil {
		t.Fatal(e)
	}
	p["grant"] = value.(map[string]string)["grant"]
	return p
}
func nextForTest(t *testing.T, s *Service, p map[string]any) personalAction {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		v, err := invoke(s, "poll", p)
		if err != nil {
			t.Fatal(err)
		}
		if a, ok := v.(map[string]any)["command"].(personalAction); ok {
			return a
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("command not delivered")
	return personalAction{}
}
func TestNativeCommandsBindToOneGrantAndNeverRedeliver(t *testing.T) {
	s, live, ctx := syntheticAccess(t)
	call := s.browser(ctx, "run", live)
	if _, err := call(ctx, "workspace_user_tab", []byte(`{"action":"links"}`)); err == nil {
		t.Fatal("missing approval")
	}
	p := leaseForTest(t, s, "tab")
	if _, err := invoke(s, "arm", p); err == nil {
		t.Fatal("second grant")
	}
	if _, err := call(ctx, "workspace_app_window", []byte(`{"action":"left"}`)); err == nil {
		t.Fatal("wrong capability")
	}
	done := make(chan string, 1)
	go func() { r, _ := call(ctx, "workspace_user_tab", []byte(`{"action":"links"}`)); done <- r.Text }()
	cmd := nextForTest(t, s, p)
	if cmd.Action != "links" {
		t.Fatal("unexpected action")
	}
	if v, e := invoke(s, "poll", p); e != nil || v.(map[string]any)["command"] != nil {
		t.Fatal("redelivered")
	}
	p["command"] = "tampered"
	p["text"] = `[{"ref":"l1","label":"Help"}]`
	if _, e := invoke(s, "finish", p); e == nil {
		t.Fatal("accepted wrong command")
	}
	p["command"] = cmd.ID
	if _, e := invoke(s, "finish", p); e != nil {
		t.Fatal(e)
	}
	if text := <-done; !strings.Contains(text, "Help") {
		t.Fatal("missing authorized label")
	}
	if _, e := invoke(s, "finish", p); e == nil {
		t.Fatal("accepted duplicate result")
	}
}

func TestRevocationDiscardsPendingAccess(t *testing.T) {
	for _, action := range []string{"stop", "turn", "disconnect", "recipient", "account", "end", "expired"} {
		t.Run(action, func(t *testing.T) {
			s, live, ctx := syntheticAccess(t)
			p := leaseForTest(t, s, "app")
			done := make(chan error, 1)
			go func() {
				_, e := s.browser(ctx, "run", live)(ctx, "workspace_app_window", []byte(`{"action":"list_buttons"}`))
				done <- e
			}()
			cmd := nextForTest(t, s, p)
			switch action {
			case "stop":
				if _, e := invoke(s, "stop", p); e != nil {
					t.Fatal(e)
				}
			case "turn":
				s.mu.Lock()
				live.personal.bind(ctx, live.personal.recipient, live.personal.current)
				s.mu.Unlock()
			case "disconnect", "recipient", "account":
				st, n, e := s.read()
				if e != nil {
					t.Fatal(e)
				}
				if action == "recipient" {
					st.Runs[0].Session = "changed"
				} else if action == "account" {
					st.Bindings["codex"] = "other"
				} else {
					st.Connected["codex"] = false
				}
				if e = s.DB.Put("state", n, st); e != nil {
					t.Fatal(e)
				}
			case "end":
				live.cancel()
			case "expired":
				s.mu.Lock()
				live.personal.lease.expires = time.Now().Add(-time.Second)
				s.mu.Unlock()
			}
			p["command"] = cmd.ID
			p["text"] = `{"buttons":["Private"]}`
			if _, e := invoke(s, "finish", p); e == nil {
				t.Fatal("stale reply")
			}
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("stale access")
				}
			case <-time.After(time.Second):
				t.Fatal("revocation failed to interrupt")
			}
		})
	}
}
func TestAccessOnlyAcceptsExactArgumentsAndVisibleLabels(t *testing.T) {
	for _, payload := range []string{`{"action":"links","origin":"https://other.example"}`, `{"action":"scroll_up","action":"scroll_down"}`, `{"action":"open_link","ref":"https://other.example"}`, `{"action":"links","runId":"forged"}`} {
		if _, ok := allowedAction("tab", "workspace_user_tab", []byte(payload)); ok {
			t.Fatal("unexpected authority")
		}
	}
	for _, payload := range []string{`{"action":"press_button","button":"x\ny"}`, `{"action":"screenshot","app":"Other"}`, `{"action":"request_access","app":"Other"}`, `{"action":"focus","app":"Other"}`} {
		if _, ok := allowedAction("app", "workspace_app_window", []byte(payload)); ok {
			t.Fatal("unexpected authority")
		}
	}
	for _, text := range []string{`null`, `[{"ref":"l1","label":"Help","url":"hidden"}]`, `[{"ref":"l1","label":"Help"},{"ref":"l1","label":"Again"}]`, `[{"ref":"l1","label":"x\ny"}]`} {
		if validLabels("links", text) {
			t.Fatal("unexpected result")
		}
	}
	if validLabels("list_buttons", `{"buttons":["Save"],"instance":"private"}`) || !validLabels("list_buttons", `{"buttons":["Save"]}`) {
		t.Fatal("button result boundary")
	}
}

func beginRequest(t *testing.T, s *Service, live *turn, job, ctx context.Context) (map[string]any, <-chan error) {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		_, err := s.browser(job, "run", live)(ctx, "workspace_app_window", []byte(`{"action":"request_access"}`))
		done <- err
	}()
	p := map[string]any{"id": "run"}
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		state, err := invoke(s, "inspect", p)
		if err != nil {
			t.Fatal(err)
		}
		info := state.(map[string]string)
		if info["request"] != "" {
			p["generation"] = info["generation"]
			p["request"] = info["request"]
			p["expires"] = time.Now().Add(time.Minute).UnixMilli()
			p["kind"] = "app"
			return p, done
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("no access request")
	return nil, nil
}

func checkAppSnapshot(t *testing.T, s *Service, requested bool, private ...string) {
	t.Helper()
	v, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	snapshot := encodeRun(t, v)
	var data struct {
		Runs []struct {
			ID                 string
			AppAccessRequested bool
		}
	}
	if json.Unmarshal(snapshot, &data) != nil || len(data.Runs) != 1 || data.Runs[0].ID != "run" || data.Runs[0].AppAccessRequested != requested {
		t.Fatal("incorrect app request visibility")
	}
	items, err := s.Handle(t.Context(), "run.items", []byte(`{"id":"run"}`))
	if err != nil {
		t.Fatal(err)
	}
	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{snapshot, encodeRun(t, items), encodeRun(t, st)} {
		for _, secret := range private {
			if bytes.Contains(data, []byte(secret)) {
				t.Fatal("private data escaped the desktop channel")
			}
		}
	}
}

func TestAppRequestWaitsForMatchingUserGrant(t *testing.T) {
	s, live, ctx := syntheticAccess(t)
	p, done := beginRequest(t, s, live, ctx, ctx)
	request := p["request"].(string)
	checkAppSnapshot(t, s, true, request, p["generation"].(string))
	for _, method := range []string{"arm", "decline"} {
		for _, wrong := range []string{"", "wrong"} {
			p["request"] = wrong
			if _, err := invoke(s, method, p); err == nil {
				t.Fatal("accepted wrong request", method)
			}
		}
	}
	p["request"] = request
	p["kind"] = "tab"
	if _, err := invoke(s, "arm", p); err == nil {
		t.Fatal("substituted capability")
	}
	if _, err := s.browser(ctx, "run", live)(ctx, "workspace_app_window", []byte(`{"action":"screenshot"}`)); err == nil {
		t.Fatal("pending request conferred access")
	}
	p["kind"] = "app"
	state, err := invoke(s, "arm", p)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	p["grant"] = state.(map[string]string)["grant"]
	checkAppSnapshot(t, s, false, request, p["grant"].(string))
	if _, err := invoke(s, "decline", p); err == nil {
		t.Fatal("replayed decision")
	}
}

func TestAppRequestRefusalAndRevocation(t *testing.T) {
	for _, reason := range []string{"decline", "stop", "cancel", "expire", "replace"} {
		t.Run(reason, func(t *testing.T) {
			s, live, job := syntheticAccess(t)
			ctx, cancel := context.WithCancel(job)
			defer cancel()
			p, done := beginRequest(t, s, live, job, ctx)
			switch reason {
			case "decline":
				if _, err := invoke(s, "decline", p); err != nil {
					t.Fatal(err)
				}
			case "stop":
				live.cancel()
			case "cancel":
				cancel()
			case "expire":
				s.mu.Lock()
				live.personal.request.expires = time.Now().Add(-time.Second)
				s.mu.Unlock()
				if _, err := invoke(s, "arm", p); err == nil {
					t.Fatal("accepted expired request")
				}
				cancel()
			case "replace":
				s.mu.Lock()
				live.personal.bind(ctx, live.personal.recipient, live.personal.current)
				s.mu.Unlock()
			}
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("unexpected grant")
				}
			case <-time.After(time.Second):
				t.Fatal("request still waiting")
			}
			if _, err := invoke(s, "arm", p); err == nil {
				t.Fatal("replayed request")
			}
			if reason == "decline" {
				if _, err := s.browser(job, "run", live)(ctx, "workspace_app_window", []byte(`{"action":"request_access"}`)); err == nil {
					t.Fatal("repeated prompt")
				}
			}
			checkAppSnapshot(t, s, false, p["request"].(string))
		})
	}
}

func jpegForTest(t *testing.T, w, h int) string {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewGray(image.Rect(0, 0, w, h)), nil); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestAppScreenshotRequiresExactCommandAndResult(t *testing.T) {
	imageData := jpegForTest(t, 48, 30)
	for _, what := range []string{"image", "stop", "text", "wrongAction"} {
		t.Run(what, func(t *testing.T) {
			s, live, ctx := syntheticAccess(t)
			p := leaseForTest(t, s, "app")
			done := make(chan agents.BrowserResult, 1)
			action := "screenshot"
			if what == "wrongAction" {
				action = "focus"
			}
			go func() {
				result, _ := s.browser(ctx, "run", live)(ctx, "workspace_app_window", []byte(`{"action":"`+action+`"}`))
				done <- result
			}()
			command := nextForTest(t, s, p)
			if command.Action != action {
				t.Fatal("wrong action")
			}
			p["jpeg"] = imageData
			p["command"] = "different"
			if _, err := invoke(s, "finish", p); err == nil {
				t.Fatal("accepted wrong command")
			}
			p["command"] = command.ID
			if what == "stop" {
				if _, err := invoke(s, "stop", map[string]any{"id": "run", "generation": p["generation"], "grant": p["grant"]}); err != nil {
					t.Fatal(err)
				}
			}
			if what == "text" {
				p["text"] = imageData
				if _, err := invoke(s, "finish", p); err == nil {
					t.Fatal("accepted mixed result")
				}
				delete(p, "jpeg")
			}
			_, err := invoke(s, "finish", p)
			result := <-done
			if what == "image" {
				if err != nil || result.JPEG != imageData || result.Text != "" {
					t.Fatal("missing image")
				}
			} else if err == nil || result != (agents.BrowserResult{}) {
				t.Fatal("unexpected data release")
			}
			checkAppSnapshot(t, s, false, imageData, p["grant"].(string), command.ID)
		})
	}
}

func TestAppImageBoundsAndTransport(t *testing.T) {
	value := jpegForTest(t, 1280, 32)
	if !validJPEG(value) {
		t.Fatal("valid image rejected")
	}
	for _, invalid := range []string{"", "AA==", value + "\n", value[:len(value)-12], jpegForTest(t, 1281, 1), jpegForTest(t, 1, 1281), base64.StdEncoding.EncodeToString(make([]byte, maxJPEG+1))} {
		if validJPEG(invalid) {
			t.Fatal("invalid JPEG accepted")
		}
	}
	worst := strings.Repeat("X", 80)
	input := encodeRun(t, map[string]string{"id": worst, "command": worst, "generation": worst, "grant": worst, "jpeg": base64.StdEncoding.EncodeToString(make([]byte, maxJPEG))})
	request := encodeRun(t, ipc.Request{ID: worst, Operation: worst, Method: "private.access.finish", Input: input, Deadline: time.Now().UnixMilli()})
	frame := encodeRun(t, map[string][]byte{"data": request, "mac": make([]byte, 32)})
	if len(frame) > ipc.Limit {
		t.Fatal("largest permitted capture exceeds IPC frame")
	}
}

func TestAppInputDispatchAfterReview(t *testing.T) {
	s, live, ctx := syntheticAccess(t)
	p := grantForTest(t, s, "app", true)
	call := s.browser(ctx, "run", live)
	for _, raw := range []string{
		`{"action":"mouse_move","x":0,"y":999}`, `{"action":"click","x":500,"y":500}`,
		`{"action":"double_click","x":999,"y":0}`, `{"action":"scroll","x":0,"y":0,"delta":-2}`,
		`{"action":"drag","x":0,"y":999,"endX":999,"endY":0}`, `{"action":"type_text","text":"Review 🌐 é "}`,
	} {
		done := make(chan agents.BrowserResult, 1)
		go func() {
			result, _ := call(ctx, "workspace_app_window", []byte(raw))
			done <- result
		}()
		cmd := nextForTest(t, s, p)
		if string(encodeRun(t, cmd.BrowserAction)) != raw {
			t.Fatal("changed window input")
		}
		checkAppSnapshot(t, s, false, "Review 🌐", cmd.ID)
		p["command"] = "tampered"
		if _, err := invoke(s, "poll", p); err == nil {
			t.Fatal("accepted wrong command")
		}
		p["command"] = cmd.ID
		p["text"] = "Done."
		if _, err := invoke(s, "finish", p); err == nil {
			t.Fatal("accepted result before native input review")
		}
		delete(p, "text")
		state, err := invoke(s, "poll", p)
		if err != nil || string(encodeRun(t, state)) != `{"authorized":true}` {
			t.Fatal("missing dispatch decision")
		}
		if _, err := invoke(s, "poll", p); err == nil {
			t.Fatal("authorized replay")
		}
		p["text"] = "private reply"
		if _, err := invoke(s, "finish", p); err != nil {
			t.Fatal(err)
		}
		delete(p, "command")
		delete(p, "text")
		if result := <-done; result.Text != "Done." || result.JPEG != "" {
			t.Fatal("unexpected input response")
		}
	}
}

func TestInputRequiresLiveExplicitAppGrant(t *testing.T) {
	for _, mode := range []string{"tab", "legacy", "cancel", "revoke", "turn", "profile", "expired", "other"} {
		t.Run(mode, func(t *testing.T) {
			s, live, job := syntheticAccess(t)
			ctx, cancel := context.WithCancel(job)
			defer cancel()
			kind := "app"
			if mode == "tab" {
				kind = "tab"
				if _, err := invoke(s, "arm", map[string]any{"id": "run", "generation": live.personal.generation, "input": true, "kind": "tab", "expires": time.Now().Add(time.Minute).UnixMilli()}); err == nil {
					t.Fatal("input on a personal tab")
				}
			}
			input := mode != "tab" && mode != "legacy"
			p := grantForTest(t, s, kind, input)
			done := make(chan error, 1)
			go func() {
				data := `{"action":"type_text","text":"Example"}`
				if mode == "other" {
					data = `{"action":"screenshot"}`
				}
				_, err := s.browser(job, "run", live)(ctx, "workspace_app_window", []byte(data))
				done <- err
			}()
			if input {
				cmd := nextForTest(t, s, p)
				p["command"] = cmd.ID
				switch mode {
				case "cancel":
					cancel()
				case "revoke":
					if _, err := invoke(s, "stop", p); err != nil {
						t.Fatal(err)
					}
				case "turn":
					s.mu.Lock()
					live.personal.bind(job, live.personal.recipient, live.personal.current)
					s.mu.Unlock()
				case "profile":
					s.mu.Lock()
					live.personal.current = func() bool { return false }
					s.mu.Unlock()
				case "expired":
					s.mu.Lock()
					live.personal.lease.pending.Deadline = time.Now().Add(-time.Second).UnixMilli()
					s.mu.Unlock()
				}
				if _, err := invoke(s, "poll", p); err == nil {
					t.Fatal("authorized stale or unrelated input")
				}
				if mode == "other" {
					cancel()
				}
			}
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("unexpected input approval")
				}
			case <-time.After(time.Second):
				t.Fatal("authorization failed to unblock")
			}
		})
	}
}
