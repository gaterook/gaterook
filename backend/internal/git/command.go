package git

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

type limitBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *limitBuffer) Write(p []byte) (int, error) {
	if len(p) > b.max-b.buf.Len() {
		return 0, errors.New("git output exceeds the review limit")
	}
	return b.buf.Write(p)
}

var (
	// Settings of a repository that start a program or lead elsewhere. A person
	// who opens somebody else's folder has not agreed to them. Git runs the
	// hooks among them even where the folder of hooks is turned off.
	unsafeConfig = regexp.MustCompile(`^(?:include(?:if)?\.|filter\.|lfs\.extension\.|hook\..*\.command$|diff\..*\.(?:command|textconv)$|merge\..*\.driver$|extensions\.partialclone$|core\.(?:worktree|gitproxy|alternaterefscommand)$|gc\.recentobjectshook$|remote\..*\.promisor$)`)
	// Settings of the person and the computer that decide how Git reads and
	// stores files, and who the author is. A filter such as Git LFS is one of
	// them. The others stay out, so none can change what Git prints or does.
	kept = regexp.MustCompile(`^(?:core\.(?:autocrlf|eol|excludesfile|attributesfile|symlinks|longpaths)|filter\..+|lfs\.storage|user\.(?:name|email))$`)

	// No hook, password helper or signature program runs, and nothing connects
	// to another computer. Only Push reaches github.com, with one helper of its
	// own. Git LFS leaves pointers in place of its files, and fill completes them.
	flags = []string{
		"--no-pager", "--no-optional-locks", "--no-replace-objects",
		"-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull, "-c", "credential.helper=", "-c", "protocol.allow=never",
		"-c", "submodule.recurse=false", "-c", "commit.gpgSign=false", "-c", "core.untrackedCache=false", "-c", "log.showSignature=false",
		"-c", "diff.external=", "-c", "maintenance.auto=false", "-c", "lfs.fetchexclude=*",
	}
	quiet    = []string{"GIT_NO_LAZY_FETCH=1", "GIT_TERMINAL_PROMPT=0", "GIT_ATTR_NOSYSTEM=1"}
	isolated = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull}
)

// command asks Git about its own records, such as refs and commits. Only the
// settings of the repository take part.
func command(ctx context.Context, dir string, args ...string) (string, error) {
	return start(ctx, dir, isolated, args...)
}

// command runs Git where the files of the checkout matter. It reads and stores
// them the way it does for the person.
func (r Repository) command(ctx context.Context, args ...string) (string, error) {
	return r.indexed(ctx, "", args...)
}

func (r Repository) indexed(ctx context.Context, index string, args ...string) (string, error) {
	env := append(isolated[:len(isolated):len(isolated)], r.settings...)
	if index != "" {
		env = append(env, "GIT_INDEX_FILE="+index)
	}
	return start(ctx, r.Root, env, args...)
}

// feed gives Git a list on its standard input.
func (r Repository) feed(ctx context.Context, list string, args ...string) (string, error) {
	return run(ctx, r.Root, strings.NewReader(list), append(isolated[:len(isolated):len(isolated)], r.settings...), args...)
}

func start(ctx context.Context, dir string, env []string, args ...string) (string, error) {
	return run(ctx, dir, nil, env, args...)
}

func run(ctx context.Context, dir string, in io.Reader, env []string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd, err := prepare(ctx, dir, env, args...)
	if err != nil {
		return "", err
	}
	cmd.Stdin = in
	// Git takes back its locks and unfinished files when it is asked to end.
	cmd.Cancel = func() error {
		if cmd.Process.Signal(syscall.SIGTERM) == nil {
			return nil
		}
		return cmd.Process.Kill()
	}
	out := &limitBuffer{max: 32 << 20}
	cmd.Stdout = out
	if err := cmd.Run(); err != nil {
		return "", errors.New("Local Git operation failed. Check the repository, branch and working tree.")
	}
	return out.buf.String(), nil
}

func prepare(ctx context.Context, dir string, env []string, args ...string) (*exec.Cmd, error) {
	git, err := programs.First(ctx, "git")
	if err != nil {
		return nil, err
	}
	cmd := git.Command(ctx, append(flags[:len(flags):len(flags)], args...)...)
	cmd.Dir = dir
	cmd.Env = append(append(cmd.Env, quiet...), env...)
	return cmd, nil
}

// setting is one entry of the list that Git prints with the place it comes from.
type setting struct{ scope, key, value string }

func (s setting) name() string { return strings.ToLower(s.key) }

func parse(list string) []setting {
	records := strings.Split(strings.TrimSuffix(list, "\x00"), "\x00")
	all := make([]setting, 0, len(records)/2)
	for i := 0; i+1 < len(records); i += 2 {
		key, value, given := strings.Cut(records[i+1], "\n")
		if !given {
			value = "true"
		}
		// These are the flags above.
		if records[i] != "command" {
			all = append(all, setting{records[i], key, value})
		}
	}
	return all
}

// configured reads the settings that apply in a checkout. It refuses the unsafe
// ones of the repository, also those of this worktree alone. The ones that it
// returns go to the calls that read and write files.
func configured(ctx context.Context, root string) ([]string, error) {
	personal, err := preferred(ctx, root)
	if err != nil {
		return nil, err
	}
	return given(personal), nil
}

func preferred(ctx context.Context, root string) ([]setting, error) {
	list, err := start(ctx, root, nil, "config", "--includes", "--show-scope", "--null", "--list")
	if err != nil {
		return nil, err
	}
	var personal []setting
	local := map[string]bool{}
	for _, s := range parse(list) {
		name := s.name()
		switch {
		case s.scope == "system" || s.scope == "global":
			if kept.MatchString(name) {
				personal = append(personal, s)
			}
		case unsafeConfig.MatchString(name):
			return nil, risky
		default:
			local[name] = true
		}
	}
	// What the repository says itself counts more.
	return slices.DeleteFunc(personal, func(s setting) bool { return local[s.name()] }), nil
}

// given hands settings to a call without naming them in its arguments.
func given(list []setting) []string {
	env := []string{"GIT_CONFIG_COUNT=" + strconv.Itoa(len(list))}
	for i, s := range list {
		env = append(env, fmt.Sprintf("GIT_CONFIG_KEY_%d=%s", i, s.key), fmt.Sprintf("GIT_CONFIG_VALUE_%d=%s", i, s.value))
	}
	return env
}
