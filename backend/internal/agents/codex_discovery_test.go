package agents

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestCodexDiscoveryProfile(t *testing.T) {
	app := App{ID: "codex", Installed: true}
	dir := temp(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got := inspectCodexProfile(ctx, app, "", dir, CachedModels{}); got.CanSignIn || got.Ready {
		t.Fatal("cancelled probe offered sign-in")
	}
	if got := inspectCodexProfile(t.Context(), app, "", dir, CachedModels{}); !got.CanSignIn || got.Ready || got.Reason != signInRequired.Error() {
		t.Fatal("clean private profile must offer sign-in", got)
	}
	if err := os.Symlink(filepath.Join(dir, "missing"), filepath.Join(dir, "auth.json")); err != nil {
		t.Fatal(err)
	}
	if got := inspectCodexProfile(t.Context(), app, "", dir, CachedModels{}); got.CanSignIn || got.Ready {
		t.Fatal("a broken credential link is not a signed-out profile")
	}
}

func TestCodexDiscoverySession(t *testing.T) {
	const signedIn = `{"id":1,"result":{"account":{"type":"chatgpt","email":"dev@example.com"},"userId":"member"}}` + "\n"
	const models = `{"id":2,"result":{"data":[{"model":"example"}]}}`
	for _, tc := range []struct {
		name, frames string
		login, ready bool
	}{
		{"signed out", `{"id":1,"result":{"account":null,"requiresOpenaiAuth":true}}`, true, false},
		{"account unavailable", `{"id":1,"error":{"code":-32000}}`, false, false},
		{"interrupted account read", "", false, false},
		{"interrupted model list", signedIn, false, false},
		{"model list unavailable", signedIn + `{"id":2,"error":{"code":-32000}}`, false, false},
		{"incomplete model list", signedIn + `{"id":2,"result":{"data":[{"model":"one","displayName":"One","supportedReasoningEfforts":[]}],"nextCursor":"more"}}`, false, false},
		{"ready", signedIn + models, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &session{in: new(output), out: bufio.NewScanner(strings.NewReader(tc.frames)), cancel: func() {}}
			got := inspectCodexSession(App{ID: "codex", Installed: true}, temp(t), p, CachedModels{})
			if got.CanSignIn != tc.login || got.Ready != tc.ready || (got.Reason == "") != tc.ready {
				t.Fatal("incorrect discovery state", got)
			}
			if tc.ready {
				if got.Binding == "" || got.Account != "dev@example.com" || len(got.Models) != 1 {
					t.Fatal("missing verified account or models")
				}
			} else if got.Binding != "" || got.Account != "" || len(got.Models)+len(got.ModelLabels)+len(got.ModelEfforts) != 0 {
				t.Fatal("published an unverified account")
			}
		})
	}
}

func TestCodexModelCatalog(t *testing.T) {
	frames := strings.Join([]string{
		`{"id":1,"result":{"account":{"type":"chatgpt","email":"dev@example.com"},"userId":"member"}}`,
		`{"id":2,"result":{"data":[{"id":"catalog-id","model":"one","displayName":"Model One","description":"private detail","supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"high"},{"reasoningEffort":"unknown"},{"reasoningEffort":"ultra"}],"serviceTiers":[{"id":"priority","name":"Fast"}]},{"model":"hidden","hidden":true,"serviceTiers":[{"id":"priority"}]},{"model":"invalid id"}],"nextCursor":"second"}}`,
		`{"id":3,"result":{"data":[{"model":"one","displayName":"Duplicate","supportedReasoningEfforts":[]},{"model":"two","supportedReasoningEfforts":[],"serviceTiers":[{"id":"flex"}]},{"model":"three","isDefault":true}]}}`,
	}, "\n")
	out := new(output)
	p := &session{in: out, out: bufio.NewScanner(strings.NewReader(frames)), cancel: func() {}}
	app := inspectCodexSession(App{ID: "codex", Installed: true}, temp(t), p, CachedModels{})
	if !app.Ready || strings.Join(app.Models, ",") != "one,two,three" || app.ModelLabels["one"] != "Model One" {
		t.Fatal("unexpected models", app)
	}
	if app.DefaultModel != "three" || !slices.Equal(app.FastModels, []string{"one"}) || !slices.Equal(app.UltraModels, []string{"one"}) {
		t.Fatal("incorrect default or modes", app)
	}
	if strings.Join(app.ModelEfforts["one"], ",") != "high" || app.ModelEfforts["two"] == nil || len(app.ModelEfforts["two"]) != 0 {
		t.Fatal("incorrect advertised efforts", app.ModelEfforts)
	}
	if _, ok := app.ModelEfforts["three"]; ok || strings.Join(app.Efforts, ",") != "low,medium,high,xhigh" {
		t.Fatal("missing default efforts")
	}
	wire, err := json.Marshal(app)
	if err != nil || strings.Contains(string(wire), "private detail") || !strings.Contains(out.String(), `"cursor":"second"`) {
		t.Fatal("incorrect catalog projection or pagination")
	}
}

// Codex continues a saved thread with the model and effort of its last turn
// unless the request names a model, so a return to the default has to name it.
func TestCodexNamesTheModelOfASavedThread(t *testing.T) {
	const (
		thread  = "d09948e4-4709-4f83-8810-77aedb25fa18"
		opened  = `"result":{"thread":{"id":"` + thread + `"},"model":"resolved"}`
		started = `"result":{"turn":{"id":"turn"}}`
		catalog = `"result":{"data":[{"model":"one","supportedReasoningEfforts":[]},{"model":"two","isDefault":true}]}`
		levels  = `"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]`
		large   = `"result":{"data":[{"model":"two","isDefault":true,` + levels + `}]}`
		both    = `"result":{"data":[{"model":"gpt-6-luna"},{"model":"gpt-6-mini",` + levels + `}]}`
		small   = `"result":{"data":[{"model":"two","isDefault":true},{"model":"gpt-6-luna",` + levels + `}]}`
	)
	for name, tc := range map[string]struct {
		req     Request
		answers []string
		want    string
	}{
		"back to the default":       {Request{Session: thread}, []string{catalog, opened, started}, "model/list thread/resume:two turn/start::default"},
		"another model":             {Request{Session: thread, Model: "one", Effort: "high"}, []string{opened, started}, "thread/resume:one turn/start:high:default"},
		"a new thread":              {Request{}, []string{opened, started}, "thread/start: turn/start::default"},
		"fast":                      {Request{Session: thread, Model: "one", Effort: "high", Fast: true}, []string{opened, started}, "thread/resume:one turn/start:high:priority"},
		"ultra":                     {Request{Model: "one", Effort: "high", Ultra: true}, []string{opened, started}, "thread/start:one turn/start:ultra:default"},
		"no default":                {Request{Session: thread}, []string{`"result":{"data":[{"model":"one"}]}`, opened, started}, "model/list thread/resume: turn/start::default"},
		"no catalog":                {Request{Session: thread}, []string{`"error":{"code":-32600}`}, "model/list"},
		"quick":                     {Request{Once: true, Quick: true}, []string{small, opened, started}, "model/list thread/start:gpt-6-luna turn/start:low:default"},
		"quick, chosen":             {Request{Once: true, Quick: true, Model: "gpt-6-mini"}, []string{both, opened, started}, "model/list thread/start:gpt-6-mini turn/start:low:default"},
		"quick, choice unavailable": {Request{Once: true, Quick: true, Model: "gpt-6-mini"}, []string{small}, "model/list"},
		"quick, choice unverified":  {Request{Once: true, Quick: true, Model: "gpt-6-luna"}, []string{`"error":{"code":-32600}`}, "model/list"},
		"quick, none small":         {Request{Once: true, Quick: true}, []string{large, opened, started}, "model/list thread/start: turn/start:low:default"},
		"quick, no catalog":         {Request{Once: true, Quick: true}, []string{`"error":{"code":-32600}`, opened, started}, "model/list thread/start: turn/start::default"},
	} {
		t.Run(name, func(t *testing.T) {
			var frames strings.Builder
			for i, answer := range tc.answers {
				fmt.Fprintf(&frames, "{\"id\":%d,%s}\n", i+1, answer)
			}
			fmt.Fprintf(&frames, "{\"method\":\"thread/tokenUsage/updated\",\"params\":{\"threadId\":%q,\"turnId\":\"turn\",\"tokenUsage\":{\"total\":{\"totalTokens\":10}}}}\n", thread)
			fmt.Fprintf(&frames, `{"method":"turn/completed","params":{"threadId":"%s","turn":{"id":"turn","status":"completed"}}}`, thread)
			out := new(output)
			s := session{cmd: &exec.Cmd{Dir: "/empty"}, in: out, out: bufio.NewScanner(strings.NewReader(frames.String()))}
			tc.req.Agent, tc.req.Prompt, tc.req.current = "codex", "Hi", func() bool { return true }
			var used string
			err := s.run(t.Context(), tc.req, nil, "key", func(ev Event) {
				if ev.Kind == "usage" {
					used = ev.UsageModel
				}
			})
			if err == nil && used != "resolved" {
				t.Fatal("missing model on the usage report", used)
			}
			var sent []string
			for line := range strings.Lines(out.String()) {
				var call struct {
					Method string
					Params struct{ Model, Effort, ServiceTier string }
				}
				if json.Unmarshal([]byte(line), &call) != nil {
					t.Fatal(line)
				}
				if call.Method != "model/list" {
					call.Method += ":" + call.Params.Model + call.Params.Effort
				}
				if call.Params.ServiceTier != "" {
					call.Method += ":" + call.Params.ServiceTier
				}
				sent = append(sent, call.Method)
			}
			if got := strings.Join(sent, " "); got != tc.want || (err == nil) != (len(sent) > 1) {
				t.Fatal(got, err)
			}
		})
	}
}

func TestCodexVersion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a shell")
	}
	dir := temp(t)
	for name, tc := range map[string]struct {
		agent, home, version string
	}{
		"the lowest":        {"gaterook/0.173.0 (Mac OS 27.2.0; arm64)", dir, "0.173.0"},
		"a later one":       {"gaterook/0.174.2 (Mac OS 27.2.0; arm64)", dir, "0.174.2"},
		"a preview":         {"gaterook/0.175.0-alpha.3 (Mac OS 27.2.0; arm64)", dir, "0.175.0-alpha.3"},
		"another major":     {"gaterook/1.0.0 (Mac OS 27.2.0; arm64)", dir, "1.0.0"},
		"an earlier one":    {"gaterook/0.172.9 (Mac OS 27.2.0; arm64)", dir, ""},
		"its own preview":   {"gaterook/0.173.0-alpha.9 (Mac OS 27.2.0; arm64)", dir, ""},
		"no version":        {"gaterook", dir, ""},
		"another client":    {"codex_cli_rs/0.174.2 (Mac OS 27.2.0; arm64)", dir, ""},
		"a foreign profile": {"gaterook/0.174.2 (Mac OS 27.2.0; arm64)", "/elsewhere", ""},
	} {
		reply, _ := json.Marshal(fields{"id": 1, "result": fields{"userAgent": tc.agent, "codexHome": tc.home}})
		ctx, cancel := context.WithCancel(t.Context())
		cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `read -r line; printf '%s\n' "$REPLY_LINE"; exec cat >/dev/null`)
		cmd.Env = []string{"PATH=/usr/bin:/bin", "REPLY_LINE=" + string(reply)}
		s, err := connect(cmd, cancel, dir)
		if (err == nil) != (tc.version != "") || err == nil && s.version != tc.version || err != nil && err != otherCodex {
			t.Fatal(name, err)
		}
		if err == nil {
			s.close()
		}
	}
}

func TestCachedCodexDiscoveryChecksIdentityButSkipsModelList(t *testing.T) {
	const signedIn = `{"id":1,"result":{"account":{"type":"chatgpt","email":"dev@example.com"},"userId":"member"}}` + "\n"
	dir := temp(t)
	probe := func(profile, frames string, cache CachedModels) (App, string) {
		out := new(output)
		p := &session{in: out, out: bufio.NewScanner(strings.NewReader(frames)), cancel: func() {}}
		return inspectCodexSession(App{ID: "codex", Installed: true}, profile, p, cache), out.String()
	}
	first, _ := probe(dir, signedIn+`{"id":2,"result":{"data":[{"model":"test","displayName":"Test","supportedReasoningEfforts":[{"reasoningEffort":"low"}]}]}}`, CachedModels{})
	first.ModelsCheckedAt = time.Now().Add(-56 * time.Minute).UnixMilli()
	cache := first.CachedModels()
	got, sent := probe(dir, signedIn, cache)
	if !got.Ready || got.ModelsCheckedAt != first.ModelsCheckedAt || got.ModelLabels["test"] != "Test" ||
		strings.Join(got.ModelEfforts["test"], ",") != "low" || !strings.Contains(sent, "account/read") || strings.Contains(sent, "model/list") {
		t.Fatal("did not reuse the verified catalog")
	}
	for _, tc := range []struct{ profile, frames string }{
		{dir, strings.Replace(signedIn, "member", "other", 1)},
		{CLIProfile(dir), signedIn},
		{dir, `{"id":1,"result":{"account":null,"requiresOpenaiAuth":true}}`},
	} {
		if got, _ := probe(tc.profile, tc.frames, cache); got.Ready || len(got.Models) > 0 {
			t.Fatal("used another account or profile's cached models")
		}
	}
	cache.ModelsCheckedAt = time.Now().Add(-time.Hour).UnixMilli()
	if got, sent := probe(dir, signedIn, cache); got.Ready || !strings.Contains(sent, "model/list") {
		t.Fatal("reused expired models")
	}
}
