package trackers

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json/v2"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// The broker accepts only the public-client exchange or an Atlassian
// rotation. Account, site and tracker scope data stay out of these requests.
type grantRequest struct {
	GrantType    string `json:"grantType"`
	Code         string `json:"code,omitempty"`
	RedirectURI  string `json:"redirectUri,omitempty"`
	Verifier     string `json:"codeVerifier,omitempty"`
	RefreshToken string `json:"refreshToken,omitempty"`
}

type issued struct {
	AccessToken  string  `json:"accessToken"`
	TokenType    string  `json:"tokenType"`
	RefreshToken *string `json:"refreshToken"`
	ExpiresIn    *int64  `json:"expiresIn"`
}

func visible(value string, max int) bool {
	if len(value) == 0 || len(value) > max {
		return false
	}
	for i := range len(value) {
		if value[i] < 0x21 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

func validGrant(provider string, grant grantRequest) bool {
	if grant.GrantType == "refresh_token" {
		return provider == "jira" && visible(grant.RefreshToken, 8192) &&
			grant.RedirectURI == "" && grant.Verifier == "" && grant.Code == ""
	}
	if grant.GrantType != "authorization_code" || !visible(grant.Code, 2048) || grant.RefreshToken != "" {
		return false
	}
	if provider == "jira" {
		return grant.RedirectURI == jiraRedirect && grant.Verifier == ""
	}
	u, err := url.Parse(grant.RedirectURI)
	if err != nil || provider != "github" || len(grant.Verifier) != 43 {
		return false
	}
	if proof, err := base64.RawURLEncoding.Strict().DecodeString(grant.Verifier); err != nil || len(proof) != 32 {
		return false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && port > 0 && grant.RedirectURI == "http://127.0.0.1:"+u.Port()+"/callback"
}

func exchange(ctx context.Context, provider string, grant grantRequest, transport http.RoundTripper) (Binding, error) {
	if !validGrant(provider, grant) {
		return Binding{}, denied
	}
	endpoint := "https://gaterook.com/api/v1/oauth/github/token"
	if provider == "jira" {
		endpoint = "https://gaterook.com/api/v1/oauth/atlassian/token"
	}
	payload, err := json.Marshal(grant)
	if err != nil {
		return Binding{}, unavailable
	}
	defer clear(payload)
	h := http.Client{Transport: transport, Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for attempt := 1; ; attempt++ {
		if ctx.Err() != nil {
			return Binding{}, contextFailure(ctx, unavailable)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return Binding{}, unavailable
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		start := time.Now().UTC()
		res, err := h.Do(req)
		if err != nil {
			return Binding{}, contextFailure(ctx, unavailable)
		}
		if res.StatusCode != http.StatusTooManyRequests {
			defer res.Body.Close()
			return parseIssued(res, provider, grant.RefreshToken, start)
		}
		// Only a pre-exchange rate limit is retryable. Never resend a code
		// or rotating token after a timeout, malformed response or 5xx.
		res.Body.Close()
		if attempt == 3 {
			return Binding{}, rateLimited
		}
		if value := res.Header.Get("Retry-After"); value != "" {
			wait, e := strconv.Atoi(value)
			if e != nil || wait < 0 || wait > attempt {
				return Binding{}, rateLimited
			}
		}
		select {
		case <-ctx.Done():
			return Binding{}, contextFailure(ctx, cancelled)
		case <-time.After(time.Duration(attempt) * time.Second):
		}
	}
}

func parseIssued(res *http.Response, provider, oldRefresh string, start time.Time) (Binding, error) {
	if res.StatusCode >= 500 {
		return Binding{}, busy
	}
	if res.StatusCode >= 400 {
		return Binding{}, denied
	}
	media, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode != 200 || err != nil || media != "application/json" && !(strings.HasPrefix(media, "application/") && strings.HasSuffix(media, "+json")) {
		return Binding{}, unavailable
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	defer clear(raw)
	var tokens issued
	if err != nil || len(raw) >= 64<<10 || json.Unmarshal(raw, &tokens) != nil ||
		!strings.EqualFold(tokens.TokenType, "bearer") || !visible(tokens.AccessToken, 16384) ||
		tokens.RefreshToken != nil && !visible(*tokens.RefreshToken, 8192) {
		return Binding{}, unavailable
	}
	b := Binding{Account: Account{Provider: provider, Method: "signin", Pending: true}, Token: tokens.AccessToken}
	if tokens.ExpiresIn != nil {
		if *tokens.ExpiresIn < 1 || *tokens.ExpiresIn > 366*86400 {
			return Binding{}, unavailable
		}
		b.ExpiresAt = start.Add(time.Duration(*tokens.ExpiresIn) * time.Second)
	}
	if provider == "jira" {
		if tokens.RefreshToken == nil || tokens.ExpiresIn == nil || *tokens.RefreshToken == oldRefresh || *tokens.RefreshToken == b.Token {
			return Binding{}, unavailable
		}
		b.RefreshToken = *tokens.RefreshToken
	}
	return b, nil
}
