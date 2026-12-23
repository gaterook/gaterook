package trackers

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Public clients and registered redirect URIs from GateRook's OAuthApps.
// Client secrets belong exclusively to the sign-in service.
const (
	githubClient = "Ov23ctr8pxy4jy8NwDha"
	jiraClient   = "VwUkEH4IseGXAbDYUgTCEtW5t8qEhYJd"
	jiraScopes   = "read:jira-work write:jira-work read:jira-user read:sprint:jira-software read:board-scope:jira-software read:project:jira offline_access"
	jiraRedirect = "http://localhost:47465/callback"
)

var (
	expired     = errors.New("EXPIRED")
	cancelled   = errors.New("CANCELLED")
	busy        = errors.New("BUSY")
	rateLimited = errors.New("RATE_LIMITED")
)

func contextFailure(ctx context.Context, otherwise error) error {
	switch ctx.Err() {
	case context.DeadlineExceeded:
		return expired
	case context.Canceled:
		return cancelled
	}
	return otherwise
}

func nonce() string {
	var data [32]byte
	rand.Read(data[:])
	return base64.RawURLEncoding.EncodeToString(data[:])
}

// authorization is the address of the consent page. GitHub takes the account that the browser is signed in with, so a
// person who adds another one has to be asked for it.
func authorization(provider, redirect, state, verifier string, another bool) string {
	q := url.Values{"state": {state}, "redirect_uri": {redirect}}
	switch provider {
	case "github":
		digest := sha256.Sum256([]byte(verifier))
		q.Set("client_id", githubClient)
		q.Set("scope", "repo read:user")
		q.Set("code_challenge_method", "S256")
		q.Set("code_challenge", base64.RawURLEncoding.EncodeToString(digest[:]))
		if another {
			q.Set("prompt", "select_account")
		}
		return "https://github.com/login/oauth/authorize?" + strings.ReplaceAll(q.Encode(), "+", "%20")
	case "jira":
		q.Set("client_id", jiraClient)
		q.Set("scope", jiraScopes)
		q.Set("audience", "api.atlassian.com")
		q.Set("response_type", "code")
		q.Set("prompt", "consent")
		return "https://auth.atlassian.com/authorize?" + strings.ReplaceAll(q.Encode(), "+", "%20")
	}
	return ""
}

func openBrowser(ctx context.Context, address string) error {
	if runtime.GOOS != "darwin" {
		return unavailable
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/open", address)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	if cmd.Run() != nil {
		return unavailable
	}
	return nil
}

// BrowserSignIn returns private review candidates. No issue operation can
// use these candidates until an explicit selection has been verified again.
// With another, the person can choose an account that the browser does not use now.
func BrowserSignIn(ctx context.Context, provider string, another bool) ([]Binding, error) {
	return browserSignIn(ctx, provider, another, direct, openBrowser)
}

type openFunc func(context.Context, string) error

func browserSignIn(parent context.Context, provider string, another bool, transport http.RoundTripper, open openFunc) ([]Binding, error) {
	if provider != "jira" && provider != "github" {
		return nil, invalid
	}
	ctx, cancel := context.WithTimeout(parent, 3*time.Minute)
	defer cancel()
	grant, err := awaitCode(ctx, provider, another, open)
	if err != nil {
		return nil, contextFailure(ctx, err)
	}
	b, err := exchange(ctx, provider, grant, transport)
	if err != nil {
		return nil, contextFailure(ctx, err)
	}
	rows, err := discover(ctx, transport, b)
	if err != nil || ctx.Err() != nil {
		return nil, contextFailure(ctx, err)
	}
	return rows, nil
}

type callback struct {
	host, state string
	used        atomic.Bool
	code        chan string
}

func (cb *callback) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	headers := w.Header()
	headers.Set("Content-Type", "text/plain; charset=utf-8")
	headers.Set("Cache-Control", "no-store")
	headers.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	headers.Set("X-Content-Type-Options", "nosniff")
	headers.Set("Referrer-Policy", "no-referrer")
	headers.Set("Connection", "close")
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !net.ParseIP(host).IsLoopback() || r.Host != cb.host || r.Method != http.MethodGet ||
		r.URL.IsAbs() || r.URL.Host != "" || r.URL.Path != "/callback" || r.URL.RawPath != "" ||
		r.ContentLength != 0 || r.URL.Fragment != "" || len(r.URL.RawQuery) > 8192 || strings.Contains(r.URL.RawQuery, "#") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q["state"]) != 1 || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(cb.state)) != 1 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	for key, values := range q {
		if len(values) != 1 || key != "state" && key != "code" && key != "error" &&
			!(q.Has("error") && (key == "error_description" || key == "error_uri")) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
	}
	// A provider denial with the correct state also ends the flow. Ignore
	// provider descriptions; neither the page nor the UI reflects input.
	success := len(q["code"]) == 1 && !q.Has("error") && visible(q.Get("code"), 2048)
	failure := len(q["error"]) == 1 && !q.Has("code") && visible(q.Get("error"), 128)
	if !success && !failure {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if !cb.used.CompareAndSwap(false, true) {
		w.WriteHeader(http.StatusGone)
		return
	}
	page := "Return to GateRook to complete sign-in. You can close this tab."
	if failure {
		page = "Sign-in was declined. You can close this tab."
	}
	headers.Set("Content-Length", strconv.Itoa(len(page)))
	io.WriteString(w, page)
	http.NewResponseController(w).Flush()
	cb.code <- q.Get("code")
}

func awaitCode(ctx context.Context, provider string, another bool, open openFunc) (grantRequest, error) {
	if ctx.Err() != nil {
		return grantRequest{}, contextFailure(ctx, unavailable)
	}
	var config net.ListenConfig
	address := "127.0.0.1:0"
	if provider == "jira" {
		address = "127.0.0.1:47465"
	}
	v4, err := config.Listen(ctx, "tcp4", address)
	if err != nil {
		return grantRequest{}, busy
	}
	defer v4.Close()
	listeners := []net.Listener{v4}
	redirect := "http://" + v4.Addr().String() + "/callback"
	verifier := ""
	if provider == "jira" {
		// The registered localhost name can resolve to either address.
		// Never start consent if another process can own one of them.
		v6, err := config.Listen(ctx, "tcp6", "[::1]:47465")
		if err != nil {
			return grantRequest{}, busy
		}
		defer v6.Close()
		listeners = append(listeners, v6)
		redirect = jiraRedirect
	} else {
		verifier = nonce()
	}
	uri, _ := url.Parse(redirect)
	cb := &callback{host: uri.Host, state: nonce(), code: make(chan string, 1)}
	server := &http.Server{
		Handler: cb, MaxHeaderBytes: 12 << 10, ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, ErrorLog: log.New(io.Discard, "", 0),
	}
	defer server.Close()
	stopped := make(chan struct{}, len(listeners))
	for _, listener := range listeners {
		go func() {
			server.Serve(listener)
			stopped <- struct{}{}
		}()
	}
	if ctx.Err() != nil || open(ctx, authorization(provider, redirect, cb.state, verifier, another)) != nil {
		return grantRequest{}, contextFailure(ctx, unavailable)
	}
	select {
	case code := <-cb.code:
		if code == "" || ctx.Err() != nil {
			return grantRequest{}, contextFailure(ctx, denied)
		}
		return grantRequest{GrantType: "authorization_code", Code: code, RedirectURI: redirect, Verifier: verifier}, nil
	case <-stopped:
		return grantRequest{}, unavailable
	case <-ctx.Done():
		return grantRequest{}, contextFailure(ctx, expired)
	}
}
