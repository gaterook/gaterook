package github

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// stand replaces the GitHub CLI with a script. It keeps what each call was given.
func stand(t *testing.T, script string) (dir string) {
	t.Helper()
	return standOf(t, "2.95.0", script)
}

func standOf(t *testing.T, version, script string) (dir string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("The stand-in is a shell script.")
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	places, own := programs.Places, programs.Dir
	programs.Places, programs.Dir = func() []string { return []string{dir} }, ""
	t.Cleanup(func() {
		programs.Places, programs.Dir = places, own
		// A read that nobody waits for ends by itself and can still write here.
		for i := 0; os.RemoveAll(dir) != nil && i < 500; i++ {
			time.Sleep(10 * time.Millisecond)
		}
	})
	text := "#!/bin/sh\ncd '" + dir + "' || exit\nif [ \"$1\" = --version ]; then echo 'gh version " + version + " (2026-06-17)'; exit; fi\n" +
		"echo \"$@\" >> calls\n/usr/bin/env > env\n" + script
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(text), 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func read(t *testing.T, path ...string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(path...))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func one(t *testing.T) *CLI {
	t.Helper()
	for c := range Copies(t.Context()) {
		return c
	}
	t.Fatal("no copy")
	return nil
}

func ask(t *testing.T, c *CLI, ctx context.Context, method, address, body string) (*http.Response, string, error) {
	t.Helper()
	var in io.Reader
	if body != "" {
		in = strings.NewReader(body)
	}
	r, err := http.NewRequestWithContext(ctx, method, address, in)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer private")
	r.Header.Set("Accept", "application/json")
	res, err := (&http.Client{Transport: c}).Do(r)
	if err != nil {
		return nil, "", err
	}
	text, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res, string(text), nil
}

func TestARequestGoesThroughTheProgram(t *testing.T) {
	t.Setenv("GH_TOKEN", "secret")
	dir := stand(t, `cat > body
printf 'HTTP/2.0 201 Created\nContent-Type: application/json\r\nX-Two: a, b\r\n\r\n{"number":15}'
`)
	res, text, err := ask(t, one(t), t.Context(), "POST", "https://api.github.com/repos/example/app/pulls?head=example%3Awork%2Fissue", `{"title":"A"}`)
	if err != nil || res.StatusCode != 201 || res.Header.Get("X-Two") != "a, b" || text != `{"number":15}` {
		t.Fatal(res, text, err)
	}
	if got := read(t, dir, "body"); got != `{"title":"A"}` {
		t.Fatal(got)
	}
	call := read(t, dir, "calls")
	for _, part := range []string{"api --hostname github.com --include --method POST ", " --header Accept: application/json ", " --input - /repos/example/app/pulls?head=example%3Awork%2Fissue\n"} {
		if !strings.Contains(call, part) {
			t.Fatal(part, call)
		}
	}
	env := read(t, dir, "env")
	if strings.Contains(call, "private") || strings.Contains(env, "secret") || !strings.Contains(env, "GH_PROMPT_DISABLED=1\n") || !strings.Contains(env, "GH_TELEMETRY=false\n") {
		t.Fatal("a sign-in of somebody else, or a question", call, env)
	}
}

func TestGitGetsTheSignInFromOneCopy(t *testing.T) {
	t.Setenv("GH_TOKEN", "secret")
	dir := stand(t, "/bin/cat > asked\nprintf 'username=alex\\npassword=made-up\\n'\n")
	// GateRook keeps its own copy in a folder whose name can have any character.
	programs.Places, programs.Dir = func() []string { return nil }, filepath.Join(dir, `it's "my" $HOME; tools`)
	bin := filepath.Join(programs.Dir, "gh-2.108.0", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "gh"), filepath.Join(bin, "gh")); err != nil {
		t.Fatal(err)
	}
	settings, env := one(t).Credentials("alex")
	helper, found := strings.CutPrefix(settings[0], "credential.https://github.com.helper=!")
	if !found || !slices.Equal(settings[1:], []string{"credential.https://github.com.username=alex"}) {
		t.Fatal(settings)
	}
	if given := strings.Join(append(settings, env...), "\n"); strings.Contains(given, "secret") || strings.Contains(given, "made-up") {
		t.Fatal("a token goes through GateRook", given)
	}
	home, _ := os.UserHomeDir()
	// Git runs the helper with the shell of the computer, which can be any of these.
	// Its own home folder is empty.
	for _, shell := range [][]string{{"/bin/sh"}, {"/bin/dash"}, {"/bin/zsh", "--emulate", "sh"}} {
		if _, err := os.Stat(shell[0]); err != nil {
			continue
		}
		os.Remove(filepath.Join(dir, "calls"))
		cmd := exec.CommandContext(t.Context(), shell[0], append(shell[1:], "-c", helper+" get")...)
		cmd.Env = append([]string{"HOME=" + t.TempDir()}, env...)
		cmd.Stdin = strings.NewReader("host=github.com\n\n")
		if out, err := cmd.Output(); err != nil || string(out) != "username=alex\npassword=made-up\n" {
			t.Fatal(shell, string(out), err)
		}
		if call, asked := read(t, dir, "calls"), read(t, dir, "asked"); call != "auth git-credential get\n" || asked != "host=github.com\n\n" {
			t.Fatal(shell, call, asked)
		}
		got := strings.Split(read(t, dir, "env"), "\n")
		for _, want := range []string{"HOME=" + home, "GH_CONFIG_DIR=" + programs.Account(), "GH_PROMPT_DISABLED=1"} {
			if !slices.Contains(got, want) {
				t.Fatal(shell, want, got)
			}
		}
	}
}

func TestAnswersThatAreErrors(t *testing.T) {
	stand(t, `case "$*" in
*/missing) printf 'HTTP/2.0 404 Not Found\nContent-Type: application/json\r\n\r\n{"message":"Not Found"}'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1;;
*/offline) echo 'error connecting to api.github.com' >&2; exit 1;;
*/nobody) echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4;;
*/broken) printf 'HTTP/2.0 200 OK\n'; exit 2;;
*/strange) echo '{"message":"no status"}';;
*/large) printf 'HTTP/2.0 200 OK\r\n\r\n'; /usr/bin/yes | /usr/bin/head -c 10000000;;
esac
`)
	c := one(t)
	if res, text, err := ask(t, c, t.Context(), "GET", "https://api.github.com/missing", ""); err != nil || res.StatusCode != 404 || text != `{"message":"Not Found"}` {
		t.Fatal(res, text, err)
	}
	for path, want := range map[string]error{"offline": unavailable, "nobody": SignedOut, "broken": unavailable, "strange": unavailable, "large": unavailable} {
		if _, _, err := ask(t, c, t.Context(), "GET", "https://api.github.com/"+path, ""); !errors.Is(err, want) {
			t.Fatal(path, err)
		}
	}
	for _, address := range []string{"https://example.org/user", "http://api.github.com/user"} {
		if _, _, err := ask(t, c, t.Context(), "GET", address, ""); !errors.Is(err, unavailable) {
			t.Fatal(address, err)
		}
	}
}

func TestAnAccountIsKnownWithoutTheNetwork(t *testing.T) {
	for script, want := range map[string]bool{
		"echo octo-dev": true,
		"echo 'could not find key \"user\"' >&2; exit 1": false,
		"echo": false,
		// It is there and has a problem. The first request names it.
		"exit 2": true,
	} {
		dir := stand(t, script+"\n")
		if got := HasAccount(t.Context()); got != want {
			t.Fatal(script, got)
		}
		if calls := read(t, dir, "calls"); calls != "config get --host github.com user\n" {
			t.Fatal(calls)
		}
	}
	programs.Places = func() []string { return nil }
	if HasAccount(t.Context()) {
		t.Fatal("an account without a program")
	}
}

// An AI app gets the copy with the account of the developer, and one that asks nothing.
func TestTheProgramOfAnAIApp(t *testing.T) {
	without := stand(t, "exit 1\n")
	with := stand(t, "echo octo-dev\n")
	programs.Places = func() []string { return []string{without, with} }
	p, err := Program(t.Context())
	if err != nil || p.Path != filepath.Join(with, "gh") || !slices.Contains(p.Env, "GH_PROMPT_DISABLED=1") {
		t.Fatal(p, err)
	}
	programs.Places = func() []string { return []string{without} }
	if p, err := Program(t.Context()); err != nil || p.Path != filepath.Join(without, "gh") {
		t.Fatal(p, err)
	}
	programs.Places = func() []string { return nil }
	if _, err := Program(t.Context()); !errors.Is(err, programs.Missing("gh")) {
		t.Fatal(err)
	}
}

// The GitHub CLI can be renewing the sign-in when nobody waits any more.
func TestARequestNobodyWaitsForEndsByItself(t *testing.T) {
	dir := stand(t, `for path in "$@"; do :; done
echo > "started-${path#/}"
until [ -e "renewed-${path#/}" ]; do /bin/sleep 0.05; done
printf 'HTTP/2.0 200 OK\r\n\r\n{}'
echo > "kept-${path#/}"
`)
	c := one(t)
	there := func(name string) bool {
		_, err := os.Stat(filepath.Join(dir, name))
		return err == nil
	}
	until := func(name string) {
		t.Helper()
		for began := time.Now(); !there(name); time.Sleep(10 * time.Millisecond) {
			if time.Since(began) > 10*time.Second {
				t.Fatal("no", name)
			}
		}
	}
	for path, end := range map[string]error{"late": context.DeadlineExceeded, "closed": context.Canceled, "ahead": context.Canceled} {
		ctx, cancel := context.WithCancel(t.Context())
		if end == context.DeadlineExceeded {
			ctx, cancel = context.WithTimeout(t.Context(), 500*time.Millisecond)
		} else {
			go func() {
				defer cancel()
				for ctx.Err() == nil && !there("started-"+path) {
					time.Sleep(10 * time.Millisecond)
				}
			}()
		}
		if path == "ahead" {
			c.Ahead(ctx, "/"+path)
		}
		if _, _, err := ask(t, c, ctx, "GET", "https://api.github.com/"+path, ""); !errors.Is(err, end) {
			t.Fatal(path, err)
		}
		cancel()
		until("started-" + path)
		// A program that got a signal would be gone by now.
		time.Sleep(200 * time.Millisecond)
		if err := os.WriteFile(filepath.Join(dir, "renewed-"+path), nil, 0600); err != nil {
			t.Fatal(err)
		}
		until("kept-" + path)
	}
	// Nothing starts for a request that has ended already.
	ended, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := ask(t, c, ended, "GET", "https://api.github.com/never", ""); !errors.Is(err, context.Canceled) || there("started-never") {
		t.Fatal(err)
	}
}

func TestReadsAheadRunSideBySide(t *testing.T) {
	dir := stand(t, `for path in "$@"; do :; done
/bin/sleep 0.4
printf 'HTTP/2.0 200 OK\r\n\r\n%s' "$path"
`)
	c := one(t)
	began := time.Now()
	paths := []string{"/a", "/b", "/c", "/d", "/e"}
	c.Ahead(t.Context(), paths...)
	for _, path := range paths {
		if _, text, err := ask(t, c, t.Context(), "GET", "https://api.github.com"+path, ""); err != nil || text != path {
			t.Fatal(path, text, err)
		}
	}
	if took := time.Since(began); took > 1500*time.Millisecond {
		t.Fatal("one after another", took)
	}
	// What was read before counts once. A later check asks GitHub again.
	if _, _, err := ask(t, c, t.Context(), "GET", "https://api.github.com/a", ""); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(read(t, dir, "calls"), "/a\n"); n != 2 {
		t.Fatal(n)
	}
	// Only a read takes an answer that is there already.
	c.Ahead(t.Context(), "/a")
	if _, _, err := ask(t, c, t.Context(), "DELETE", "https://api.github.com/a", ""); err != nil || !strings.Contains(read(t, dir, "calls"), "--method DELETE") {
		t.Fatal(err)
	}
}

const login = `echo >&2
echo '! First copy your one-time code: AB12-CD34' >&2
echo 'Open this URL to continue in your web browser: https://github.com/login/device' >&2
`

// From 2.101 the GitHub CLI copies the code by itself, unless it is told not to.
const copied = `echo >&2
echo '! One-time code (AB12-CD34) copied to clipboard' >&2
echo 'Open this URL to continue in your web browser: https://github.com/login/device' >&2
`

func TestSignInOfEachVersion(t *testing.T) {
	plain := []string{"auth", "login", "--hostname", "github.com", "--web", "--skip-ssh-key"}
	for _, v := range []struct {
		version, says string
		args          []string
	}{
		{"2.40.0", login, plain},
		{"2.100.3", login, plain},
		{"2.101.0", login, append(plain[:len(plain):len(plain)], "--clipboard=false")},
		{"2.108.0", copied, append(plain[:len(plain):len(plain)], "--clipboard=false")},
		{"3.0.0", login, append(plain[:len(plain):len(plain)], "--clipboard=false")},
	} {
		dir := standOf(t, v.version, v.says)
		s, err := Begin(t.Context())
		if err != nil || s.Code != "AB12-CD34" {
			t.Fatal(v.version, s, err)
		}
		if done, err := s.Wait(t.Context()); !done || err != nil {
			t.Fatal(v.version, done, err)
		}
		if call := strings.Fields(read(t, dir, "calls")); !slices.Equal(call, v.args) {
			t.Fatal(v.version, call)
		}
	}
}

func TestSignIn(t *testing.T) {
	dir := stand(t, login+`until [ -e approved ]; do /bin/sleep 0.05; done
`)
	s, err := Begin(t.Context())
	if err != nil || s.Code != "AB12-CD34" || s.Own {
		t.Fatal(s, err)
	}
	short, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if done, err := s.Wait(short); done || err != nil {
		t.Fatal("GitHub still waits", done, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "approved"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if done, err := s.Wait(t.Context()); !done || err != nil {
		t.Fatal(done, err)
	}
}

func TestSignInOfTheOwnCopyStaysWithGateRook(t *testing.T) {
	dir := standOf(t, "2.108.0", login)
	programs.Places, programs.Dir = func() []string { return nil }, filepath.Join(dir, "tools")
	bin := filepath.Join(programs.Dir, "gh-2.108.0", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "gh"), filepath.Join(bin, "gh")); err != nil {
		t.Fatal(err)
	}
	s, err := Begin(t.Context())
	if err != nil || !s.Own {
		t.Fatal(s, err)
	}
	if done, err := s.Wait(t.Context()); !done || err != nil {
		t.Fatal(done, err)
	}
	account := filepath.Join(programs.Dir, "gh-account")
	if !slices.Contains(strings.Split(read(t, dir, "env"), "\n"), "GH_CONFIG_DIR="+account) {
		t.Fatal(read(t, dir, "env"))
	}
	if st, err := os.Stat(account); err != nil || st.Mode().Perm() != 0700 {
		t.Fatal(st, err)
	}
}

func TestSignInThatDoesNotFinish(t *testing.T) {
	stand(t, login+"exec /bin/sleep 20\n")
	s, err := Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(100*time.Millisecond, cancel)
	if done, err := s.Wait(ctx); done || !errors.Is(err, context.Canceled) {
		t.Fatal(done, err)
	}
	if done, err := s.Wait(t.Context()); done || !errors.Is(err, context.Canceled) {
		t.Fatal("it goes on without the person", done, err)
	}
	stand(t, login+"exit 1\n")
	if s, err = Begin(t.Context()); err != nil {
		t.Fatal(err)
	}
	if done, err := s.Wait(t.Context()); done || !errors.Is(err, unavailable) {
		t.Fatal(done, err)
	}
	stand(t, "echo 'error connecting to github.com' >&2; exit 1\n")
	if _, err = Begin(t.Context()); !errors.Is(err, unavailable) {
		t.Fatal(err)
	}
	programs.Places = func() []string { return nil }
	if _, err = Begin(t.Context()); err == nil || err.Error() != "GITHUB_CLI_REQUIRED" {
		t.Fatal(err)
	}
}
