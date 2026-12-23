// Package github sends requests with the GitHub CLI and lets Git push with its
// sign-in. The CLI keeps that sign-in for the person, and GateRook never reads it.
package github

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"iter"
	"net/http"
	"net/textproto"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

var (
	// SignedOut says that the GitHub CLI has no account that GitHub accepts.
	SignedOut   = errors.New("GITHUB_SIGN_IN")
	unavailable = errors.New("UNAVAILABLE")

	// Nothing asks, looks for updates or reports the use of the program.
	quiet = []string{"GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_NO_EXTENSION_UPDATE_NOTIFIER=1", "GH_TELEMETRY=false", "GH_SPINNER_DISABLED=1", "NO_COLOR=1"}
)

const (
	maxAnswer = 9 << 20
	// Before a request the GitHub CLI can wait a minute for another copy, and two
	// more for a new token.
	longest = 5 * time.Minute
)

// CLI sends requests to the API of github.com with one copy of the GitHub CLI.
type CLI struct {
	program programs.Program
	mu      sync.Mutex
	started map[string]chan answer
}

type answer struct {
	response *http.Response
	err      error
}

// Copies yields the copies that are on this computer, those of the person first.
func Copies(ctx context.Context) iter.Seq[*CLI] {
	return func(yield func(*CLI) bool) {
		for p := range programs.All(ctx, "gh") {
			if !yield(&CLI{program: p, started: map[string]chan answer{}}) {
				return
			}
		}
	}
}

// HasAccount tells whether a copy has an account for github.com. The copy looks
// into its own settings and asks nobody on the network. A copy that gives no clear
// answer counts too: the first request that needs it says what is wrong.
func HasAccount(ctx context.Context) bool {
	for p := range programs.All(ctx, "gh") {
		if hasAccount(ctx, p) {
			return true
		}
	}
	return false
}

func hasAccount(ctx context.Context, p programs.Program) bool {
	limited, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	said := new(heard)
	cmd := command(limited, p, "config", "get", "--host", "github.com", "user")
	cmd.Stdout = said
	err := cmd.Run()
	var exit *exec.ExitError
	nobody := err == nil && !bool(*said) || errors.As(err, &exit) && exit.ExitCode() == 1
	return !nobody
}

// Program returns the copy that an AI app may use, and its variables. A copy with
// an account comes before one without.
func Program(ctx context.Context) (programs.Program, error) {
	for p := range programs.All(ctx, "gh") {
		if hasAccount(ctx, p) {
			p.Env = append(p.Env, quiet...)
			return p, nil
		}
	}
	p, err := programs.First(ctx, "gh")
	p.Env = append(p.Env, quiet...)
	return p, err
}

// heard notes that a program said something, and not what.
type heard bool

func (h *heard) Write(p []byte) (int, error) {
	*h = *h || len(bytes.TrimSpace(p)) > 0
	return len(p), nil
}

func command(ctx context.Context, p programs.Program, args ...string) *exec.Cmd {
	cmd := p.Command(ctx, args...)
	cmd.Env = append(cmd.Env, quiet...)
	return cmd
}

// Credentials lets Git ask this copy for the sign-in of an account on github.com.
// One program hands the token to the other: it comes into no argument and no
// variable, and GateRook does not see it. The copy answers for its active account
// alone, so a push stops when somebody else has signed in since the person agreed.
// Git itself does not get the home folder, where the copy finds its accounts.
func (c *CLI) Credentials(account string) (settings, env []string) {
	const (
		site = "credential.https://github.com."
		// The copy can be renewing the sign-in when a push has to end, and loses it
		// if it ends too. With -m a shell gives a background job a process group of
		// its own, which the end of the push does not reach. The shell of macOS can
		// do that without a terminal, and others cannot. There the copy is asked to
		// end like the rest, and version 2.108 finishes the renewal first.
		helper = `!f() { (set -m) 2>/dev/null && set -m; HOME="$GATEROOK_HOME" "$GATEROOK_GH" auth git-credential "$1" <&3 & wait $!; }; exec 3<&0; f`
	)
	home, _ := os.UserHomeDir()
	env = append([]string{"GATEROOK_GH=" + c.program.Path, "GATEROOK_HOME=" + home}, c.program.Env...)
	return []string{site + "helper=" + helper, site + "username=" + account}, append(env, quiet...)
}

// Ahead starts reads that the caller needs one after another. The GitHub CLI
// opens a connection for each request, so side by side they take as long as one.
// Each answer counts once.
func (c *CLI) Ahead(ctx context.Context, paths ...string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, path := range paths {
		got := make(chan answer, 1)
		c.started[path] = got
		go func() {
			ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			response, err := c.send(ctx, http.MethodGet, path, http.Header{"Accept": {"application/json"}}, nil)
			got <- answer{response, err}
		}()
	}
}

// RoundTrip leaves out the authorization of a request. The GitHub CLI adds its own.
func (c *CLI) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != "https" || r.URL.Host != "api.github.com" {
		return nil, unavailable
	}
	path := r.URL.RequestURI()
	if r.Method == http.MethodGet {
		c.mu.Lock()
		got := c.started[path]
		delete(c.started, path)
		c.mu.Unlock()
		if got != nil {
			select {
			case a := <-got:
				return a.response, a.err
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
	}
	return c.send(r.Context(), r.Method, path, r.Header, r.Body)
}

// send waits for the answer no longer than ctx lasts, but the program always ends
// by itself. It can be renewing the sign-in of the person, and a program that is
// killed at that moment loses it.
func (c *CLI) send(ctx context.Context, method, path string, header http.Header, body io.Reader) (*http.Response, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	args := []string{"api", "--hostname", "github.com", "--include", "--method", method}
	for name, values := range header {
		for _, v := range values {
			if name != "Authorization" {
				args = append(args, "--header", name+": "+v)
			}
		}
	}
	if body != nil {
		args = append(args, "--input", "-")
	}
	running, cancel := context.WithTimeout(context.WithoutCancel(ctx), longest)
	cmd := command(running, c.program, append(args, path)...)
	cmd.Stdin = body
	out := &limited{}
	cmd.Stdout = out
	ended := make(chan error, 1)
	go func() {
		defer cancel()
		ended <- cmd.Run()
	}()
	var err error
	select {
	case err = <-ended:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	var exit *exec.ExitError
	switch {
	case out.full:
		return nil, unavailable
	case err == nil:
	case errors.As(err, &exit) && exit.ExitCode() == 4:
		return nil, SignedOut
	case !errors.As(err, &exit) || exit.ExitCode() != 1:
		return nil, unavailable
	}
	// An answer that is an error ends the program with 1, but is printed too.
	response, ok := parse(out.buf.Bytes())
	if !ok {
		return nil, unavailable
	}
	return response, nil
}

type limited struct {
	buf  bytes.Buffer
	full bool
}

func (b *limited) Write(p []byte) (int, error) {
	if len(p) > maxAnswer-b.buf.Len() {
		b.full = true
		return 0, unavailable
	}
	return b.buf.Write(p)
}

// parse reads the status, the header and the body that the GitHub CLI prints. The
// header does not have to tell the length of the body, so this is no HTTP stream.
func parse(data []byte) (*http.Response, bool) {
	lines := bufio.NewReader(bytes.NewReader(data))
	first, err := lines.ReadString('\n')
	proto, rest, _ := strings.Cut(strings.TrimSpace(first), " ")
	number, _, _ := strings.Cut(rest, " ")
	status, e := strconv.Atoi(number)
	if err != nil || !strings.HasPrefix(proto, "HTTP/") || e != nil || status < 100 || status > 599 {
		return nil, false
	}
	header, err := textproto.NewReader(lines).ReadMIMEHeader()
	if err != nil {
		return nil, false
	}
	return &http.Response{Status: rest, StatusCode: status, Proto: proto, Header: http.Header(header), Body: io.NopCloser(lines), ContentLength: -1}, true
}
