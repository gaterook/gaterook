package git

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Why a branch did not reach GitHub. These reach the person as codes.
var (
	// Diverged says that GitHub has commits on the branch that the reviewed one
	// does not continue.
	Diverged = errors.New("BRANCH_DIVERGED")
	// Unsent leaves open what GitHub has. A connection can also end right after
	// GitHub took the commit.
	Unsent = errors.New("PUSH_FAILED")

	reviewable = regexp.MustCompile(`^[a-f0-9]{40}$`)
	// What Git and GitHub say when they refuse. The text itself goes no further.
	refusals = []struct {
		said *regexp.Regexp
		err  error
	}{
		{regexp.MustCompile(`(?m)^!\t.*\t\[rejected\] `), Diverged},
		{regexp.MustCompile("refusing to allow .* workflow"), errors.New("PUSH_WORKFLOW")},
		{regexp.MustCompile(`GH008: `), errors.New("PUSH_LFS")},
		{regexp.MustCompile(`(?m)^!\t.*\t\[remote rejected\] `), errors.New("PUSH_REFUSED")},
		{regexp.MustCompile(`(?i)rate limit|returned error: 429`), errors.New("RATE_LIMITED")},
		{regexp.MustCompile(`Authentication failed|could not read (?:Username|Password)|returned error: 401`), errors.New("GITHUB_SIGN_IN")},
		{regexp.MustCompile(`returned error: (?:3\d\d|403|404|410)|(?m)^fatal: repository .* not found`), errors.New("DENIED")},
	}
	// The request of the window waits a little longer.
	patience = 150 * time.Second
)

// Push sends the reviewed commit to the branch of a run on github.com. It is the
// only command here that connects to another computer. The settings and variables
// say whose sign-in Git asks for.
//
// The command runs in an empty repository that borrows the objects of the real
// one. So no setting, hook or remote of either the repository or the person takes
// part: they could lead the commits elsewhere, turn off the check of the
// certificate or start a program. Git refuses to replace commits on GitHub that
// the sent one does not continue.
func Push(ctx context.Context, root, scope, commit, branch string, settings, env []string) error {
	address := "https://github.com/" + scope
	if githubIdentity(address) != scope || !reviewable.MatchString(commit) || !strings.HasPrefix(branch, "update/") {
		return invalid
	}
	r, err := inspect(ctx, root, false)
	if err != nil {
		return err
	}
	if r.Branch != branch || r.Head != commit {
		return stale
	}
	bare, err := os.MkdirTemp("", "gaterook-push-*")
	if err != nil {
		return Unsent
	}
	defer os.RemoveAll(bare)
	if _, err := command(ctx, bare, "init", "--quiet", "--bare", "--object-format=sha1", "--template=", "."); err != nil {
		return Unsent
	}
	// A shallow clone lists the commits whose parents it does not have.
	if list, err := os.ReadFile(filepath.Join(r.common, "shallow")); err == nil {
		if os.WriteFile(filepath.Join(bare, "shallow"), list, 0600) != nil {
			return Unsent
		}
	}
	args := []string{
		"-c", "protocol.https.allow=always", "-c", "http.sslVerify=true", "-c", "http.followRedirects=false",
		// Without this Git repeats a request that GitHub turns down for now again
		// and again.
		"-c", "http.maxRetries=1",
		// The branches on GitHub can end in commits that are not here. Git then asks
		// for one that both sides have, and does not send the whole history.
		"-c", "push.negotiate=true",
	}
	for _, s := range settings {
		args = append(args, "-c", s)
	}
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	// Git also takes sign-ins from a file in the home folder, and those can belong
	// to another account.
	env = append(append(isolated[:len(isolated):len(isolated)], env...), "HOME="+bare, "GIT_OBJECT_DIRECTORY="+filepath.Join(r.common, "objects"))
	cmd, err := prepare(ctx, bare, env, append(args, "push", "--porcelain", address+".git", commit+":refs/heads/"+branch)...)
	if err != nil {
		return err
	}
	together(cmd)
	said := &limitBuffer{max: 1 << 20}
	cmd.Stdout, cmd.Stderr = said, said
	if cmd.Run() == nil {
		return nil
	}
	if ctx.Err() != nil {
		return Unsent
	}
	for _, v := range refusals {
		if v.said.Match(said.buf.Bytes()) {
			return v.err
		}
	}
	return Unsent
}
