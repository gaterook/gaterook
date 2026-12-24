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
func leaseForTest(t *testing.T, s *Service) map[string]any {
	t.Helper()
	p := map[string]any{"id": "run"}
	value, e := invoke(s, "inspect", p)
	if e != nil {
		t.Fatal(e)
	}
	p["generation"] = value.(map[string]string)["generation"]
	p["expires"] = time.Now().Add(time.Minute).UnixMilli()
	value, e = invoke(s, "arm", p)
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
	p := leaseForTest(t, s)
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
			p := leaseForTest(t, s)
			done := make(chan error, 1)
			go func() {
				_, e := s.browser(ctx, "run", live)(ctx, "workspace_user_tab", []byte(`{"action":"links"}`))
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
			p["text"] = `[{"ref":"l1","label":"Private"}]`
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
		if _, ok := allowedAction("workspace_user_tab", []byte(payload)); ok {
			t.Fatal("unexpected authority")
		}
	}
	for _, text := range []string{`null`, `[{"ref":"l1","label":"Help","url":"hidden"}]`, `[{"ref":"l1","label":"Help"},{"ref":"l1","label":"Again"}]`, `[{"ref":"l1","label":"x\ny"}]`} {
		if validLabels(text) {
			t.Fatal("unexpected result")
		}
	}
	if !validLabels(`[{"ref":"l1","label":"Help"}]`) {
		t.Fatal("refused a label")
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

func TestPictureBoundsAndTransport(t *testing.T) {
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
	input := encodeRun(t, map[string]string{"id": worst, "command": worst, "text": strings.Repeat("x", 24<<10), "jpeg": base64.StdEncoding.EncodeToString(make([]byte, maxJPEG))})
	request := encodeRun(t, ipc.Request{ID: worst, Operation: worst, Method: "private.computer.finish", Input: input, Deadline: time.Now().UnixMilli()})
	frame := encodeRun(t, map[string][]byte{"data": request, "mac": make([]byte, 32)})
	if len(frame) > ipc.Limit {
		t.Fatal("largest permitted capture exceeds IPC frame")
	}
}
