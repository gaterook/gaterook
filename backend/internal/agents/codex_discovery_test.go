package agents

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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
		`{"id":2,"result":{"data":[{"id":"catalog-id","model":"one","displayName":"Model One","description":"private detail","supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"high"},{"reasoningEffort":"unknown"},{"reasoningEffort":"ultra"}]},{"model":"hidden","hidden":true},{"model":"invalid id"}],"nextCursor":"second"}}`,
		`{"id":3,"result":{"data":[{"model":"one","displayName":"Duplicate","supportedReasoningEfforts":[]},{"model":"two","supportedReasoningEfforts":[]},{"model":"three"}]}}`,
	}, "\n")
	out := new(output)
	p := &session{in: out, out: bufio.NewScanner(strings.NewReader(frames)), cancel: func() {}}
	app := inspectCodexSession(App{ID: "codex", Installed: true}, temp(t), p, CachedModels{})
	if !app.Ready || strings.Join(app.Models, ",") != "one,two,three" || app.ModelLabels["one"] != "Model One" {
		t.Fatal("unexpected models", app)
	}
	if strings.Join(app.ModelEfforts["one"], ",") != "high,ultra" || app.ModelEfforts["two"] == nil || len(app.ModelEfforts["two"]) != 0 {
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
