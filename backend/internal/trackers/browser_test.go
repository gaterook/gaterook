package trackers

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

func brokerResponse(body string) (*http.Response, error) {
	r, _ := ok(body)
	r.Header = http.Header{"Content-Type": {"application/json; charset=utf-8"}}
	return r, nil
}

func TestCallbackRequiresLocalExactSingleUseState(t *testing.T) {
	cb := callback{host: "localhost:47465", state: nonce(), code: make(chan string, 1)}
	good := "/callback?state=" + cb.state + "&code=private"
	try := func(path, method, host, remote string, status int) {
		t.Helper()
		r := httptest.NewRequest(method, path, nil)
		r.Host, r.RemoteAddr = host, remote
		w := httptest.NewRecorder()
		cb.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Referrer-Policy") != "no-referrer" ||
			strings.Contains(w.Body.String(), cb.state) || strings.Contains(w.Body.String(), "private") {
			t.Fatalf("unsafe callback handling, status %d", w.Code)
		}
	}
	local := "127.0.0.1:49152"
	for _, path := range []string{
		"/callback", "/callback?code=private", "/callback?state=wrong&code=private",
		"/else" + good, "/%63allback" + strings.TrimPrefix(good, "/callback"),
		"http://localhost:47465" + good, good + "&state=" + cb.state, good + "&code=other",
		good + "&error=denied", good + "&Code=case-alias", good + "&redirect_uri=untrusted", good + "%0A", good + "%00", good + strings.Repeat("x", 9000),
	} {
		try(path, "GET", cb.host, local, 400)
	}
	try(good, "POST", cb.host, local, 400)
	try(good, "GET", "localhost:1234", local, 400)
	try(good, "GET", "localhost.attacker.invalid:47465", local, 400)
	try(good, "GET", cb.host, "192.0.2.100:20", 400)
	try(good, "GET", cb.host, "[::1]:49152", 200)
	try(good, "GET", cb.host, local, 410)
	if len(cb.code) != 1 || <-cb.code != "private" {
		t.Fatal("invalid or replayed callback consumed a grant")
	}
}

// This client only connects to a listener opened here. The browser and
// every provider or broker request are replaced by in-process test functions.
func sendLoopback(t *testing.T, ctx context.Context, redirect, state, query string, expected int) {
	t.Helper()
	uri, err := url.Parse(redirect)
	if err != nil || uri.Scheme != "http" || uri.Path != "/callback" ||
		(uri.Hostname() != "127.0.0.1" && redirect != jiraRedirect) {
		t.Fatal("unsafe redirect")
	}
	address := "http://127.0.0.1:" + uri.Port() + "/callback?state=" + state + "&" + query
	r, _ := http.NewRequestWithContext(ctx, "GET", address, nil)
	r.Host = uri.Host
	h := http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := h.Do(r)
	if err != nil {
		t.Fatal("callback failed")
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != expected || strings.Contains(string(body), state) || strings.Contains(string(body), "private") {
		t.Fatal("callback response was invalid")
	}
}

func TestBrowserGitHubExchangeAndScopeReview(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var redirect, challenge, state, verifier string
	var exchanges int
	open := func(ctx context.Context, address string) error {
		u, err := url.Parse(address)
		if err != nil || u.Scheme != "https" || u.Host != "github.com" || u.Path != "/login/oauth/authorize" {
			t.Fatal("wrong browser destination")
		}
		q := u.Query()
		redirect, challenge, state = q.Get("redirect_uri"), q.Get("code_challenge"), q.Get("state")
		if q.Get("client_id") != "Ov23ctr8pxy4jy8NwDha" || q.Get("scope") != "repo read:user" ||
			q.Get("code_challenge_method") != "S256" || len(challenge) != 43 || len(state) != 43 ||
			!strings.HasPrefix(redirect, "http://127.0.0.1:") || len(q) != 6 {
			t.Fatal("invalid public GitHub request")
		}
		sendLoopback(t, ctx, redirect, "forged", "code=private", 400)
		sendLoopback(t, ctx, redirect, state, "code=private", 200)
		sendLoopback(t, ctx, redirect, state, "code=private", 410)
		return nil
	}
	scenario := ""
	rt := transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme != "https" {
			t.Fatal("unexpected protocol")
		}
		if r.URL.Host == "gaterook.com" {
			exchanges++
			var body map[string]string
			if r.Method != "POST" || r.URL.RequestURI() != "/api/v1/oauth/github/token" || r.Header.Get("Authorization") != "" ||
				r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(r.Body).Decode(&body) != nil ||
				len(body) != 4 || body["grantType"] != "authorization_code" || body["redirectUri"] != redirect || body["code"] != "private" {
				t.Fatal("unexpected authorization exchange")
			}
			verifier = body["codeVerifier"]
			digest := sha256.Sum256([]byte(verifier))
			if verifier == state || len(verifier) != 43 || base64.RawURLEncoding.EncodeToString(digest[:]) != challenge {
				t.Fatal("GitHub proof does not match")
			}
			return brokerResponse(`{"accessToken":"fictional-secret","tokenType":"Bearer"}`)
		}
		if r.URL.Host != "api.github.com" || r.Header.Get("Authorization") != "Bearer fictional-secret" || r.Method != "GET" {
			t.Fatal("credential recipient mismatch")
		}
		switch r.URL.Path {
		case "/user":
			if scenario == "wrong-account" {
				return ok(`{"id":4,"login":"demo"}`)
			}
			if scenario == "revoked" {
				return &http.Response{StatusCode: 401, Body: http.NoBody}, nil
			}
			return ok(`{"id":42,"login":"demo"}`)
		case "/user/repos":
			return ok(`[{"id":7,"full_name":"Demo/App"},{"id":9,"full_name":"Demo/Second"}]`)
		case "/repos/demo/app":
			if scenario == "moved" {
				return ok(`{"id":44,"full_name":"Demo/App"}`)
			}
			return ok(`{"id":7,"full_name":"Demo/App"}`)
		case "/repos/demo/app/issues":
			return ok("[]")
		}
		t.Fatal("provider query escaped selected repository")
		return nil, nil
	})
	proposed, err := browserSignIn(ctx, "github", false, rt, open)
	if err != nil || len(proposed) != 1 || exchanges != 1 {
		t.Fatal("expected exactly one verified GitHub exchange", err)
	}
	list, err := MergePending(nil, proposed, "")
	if err != nil || !list[0].Pending || list[0].Method != "signin" || !slices.Equal(list[0].Scopes, []string{"demo/app", "demo/second"}) {
		t.Fatal("missing pending review", err)
	}
	status, err := execute(t, rt, list, "integration.status", args{})
	data, _ := json.Marshal(status.View)
	for _, private := range []string{"fictional-secret", "private", "Principal", "Containers", "https://", redirect, state, verifier} {
		if err != nil || strings.Contains(string(data), private) {
			t.Fatal("private data crossed the public boundary")
		}
	}
	id := list[0].ID
	if _, err := execute(t, rt, list, "issue.list", args{"id": id}); err != denied {
		t.Fatal("sign-in silently enabled issue access")
	}
	if _, err := execute(t, rt, list, "integration.result", args{"id": id, "scopes": []string{"another/app"}}); err != denied {
		t.Fatal("unlisted repository accepted")
	}
	review := args{"id": id, "scopes": []string{"demo/app"}}
	for _, scenario = range []string{"wrong-account", "moved", "revoked"} {
		if _, err := execute(t, rt, list, "integration.result", review); err != denied {
			t.Fatal("stale grant accepted", scenario)
		}
	}
	scenario = ""
	active, err := execute(t, rt, list, "integration.result", review)
	if err != nil || len(active.Bindings) != 1 || active.Bindings[0].Pending || len(active.Bindings[0].Containers) != 1 ||
		active.Bindings[0].Containers["demo/app"] != "7" {
		t.Fatal("review did not narrow the grant", err)
	}
	if _, err := execute(t, rt, active.Bindings, "issue.list", args{"id": id}); err != nil {
		t.Fatal("reviewed access failed", err)
	}
	if _, err := execute(t, rt, active.Bindings, "integration.result", args{"id": id, "scopes": []string{"demo/second"}}); err != denied {
		t.Fatal("discarded repository could be revived")
	}
	active.Bindings[0].ExpiresAt = time.Now().Add(-time.Second)
	if _, err := execute(t, rt, active.Bindings, "issue.list", args{"id": id}); err != expired {
		t.Fatal("expired credential reached provider")
	}
}

func TestBrowserCancellationAndRefusal(t *testing.T) {
	var previous string
	for _, scenario := range []string{"cancel", "denial", "open-failure", "timeout"} {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		want := cancelled
		transport := transport(func(*http.Request) (*http.Response, error) {
			t.Fatal("cancelled flow reached broker")
			return nil, nil
		})
		if scenario == "timeout" {
			cancel()
			ctx, cancel = context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
			want = expired
		}
		_, err := browserSignIn(ctx, "github", true, transport, func(ctx context.Context, address string) error {
			u, _ := url.Parse(address)
			if u.Query().Get("prompt") != "select_account" {
				t.Fatal("no choice of another account")
			}
			state := u.Query().Get("state")
			if state == previous {
				t.Fatal("OAuth state reused")
			}
			previous = state
			switch scenario {
			case "cancel":
				cancel()
			case "denial":
				want = denied
				sendLoopback(t, ctx, u.Query().Get("redirect_uri"), state, "error=access_denied&error_description=private", 200)
			case "open-failure":
				want = unavailable
				return errors.New("unsafe failure with private URL")
			default:
				t.Fatal("opened a browser after deadline")
			}
			return nil
		})
		cancel()
		if err != want {
			t.Fatal("unsafe or unexpected sign-in error", scenario)
		}
	}
}

func TestBrokerRejectsUntrustedResponses(t *testing.T) {
	grant := grantRequest{GrantType: "authorization_code", RedirectURI: jiraRedirect, Code: "fictional-code"}
	for _, tc := range []struct {
		status int
		media  string
		body   string
		want   error
	}{
		{307, "text/html", "private", unavailable},
		{400, "application/json", `{"error":"invalid_grant","description":"private"}`, denied},
		{429, "application/json", "private", rateLimited},
		{500, "application/json", "private", busy},
		{200, "text/plain", `{"accessToken":"access","tokenType":"Bearer","refreshToken":"refresh","expiresIn":3600}`, unavailable},
		{200, "application/json", `{"accessToken":"access","accessToken":"other","tokenType":"Bearer","refreshToken":"refresh","expiresIn":3600}`, unavailable},
		{200, "application/json", `{"accessToken":"a b","tokenType":"Bearer","refreshToken":"refresh","expiresIn":3600}`, unavailable},
		{200, "application/json", `{"accessToken":"a","tokenType":"Basic","refreshToken":"refresh","expiresIn":3600}`, unavailable},
		{200, "application/json", `{"accessToken":"a","tokenType":"Bearer","expiresIn":3600}`, unavailable},
		{200, "application/json", `{"accessToken":"a","tokenType":"Bearer","refreshToken":"b","expiresIn":0}`, unavailable},
		{200, "application/json", `{"accessToken":"a","tokenType":"Bearer","refreshToken":"b","expiresIn":999999999999}`, unavailable},
		{200, "application/json", strings.Repeat("x", 64<<10), unavailable},
	} {
		calls := 0
		out, err := exchange(t.Context(), "jira", grant, transport(func(r *http.Request) (*http.Response, error) {
			calls++
			if r.URL.Host != "gaterook.com" || r.Method != "POST" {
				t.Fatal("broker redirected")
			}
			return &http.Response{StatusCode: tc.status, Header: http.Header{"Content-Type": {tc.media}, "Location": {"https://untrusted.invalid"}, "Retry-After": {"99"}}, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
		}))
		if err != tc.want || calls != 1 || out.Token != "" {
			t.Fatal("invalid response accepted or grant replayed", tc.status)
		}
	}
}
