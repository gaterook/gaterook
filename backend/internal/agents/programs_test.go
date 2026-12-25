package agents

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

func TestACommandWithoutAShellIsWhatItShows(t *testing.T) {
	for command, want := range map[string][]string{
		"git log -5":             {"git", "log", "-5"},
		"  git\tlog  --oneline ": {"git", "log", "--oneline"},
		`git commit -m 'It'\''s $5 for "you" & me'`: {"git", "commit", "-m", `It's $5 for "you" & me`},
		`git commit -m "a \"b\" \\ \n c | d"`:       {"git", "commit", "-m", `a "b" \ \n c | d`},
		"git commit -m 'one\n\ntwo'":                {"git", "commit", "-m", "one\n\ntwo"},
		"git log \\\n  --stat":                      {"git", "log", "--stat"},
		`git log --author=""`:                       {"git", "log", "--author="},
		`git commit -m ''`:                          {"git", "commit", "-m", ""},
		"git show HEAD@{1}~2^{tree}":                {"git", "show", "HEAD@{1}~2^{tree}"},
		"gh api repos/{owner}/{repo}/pulls":         {"gh", "api", "repos/{owner}/{repo}/pulls"},
		"git ls-files '*.go' \\*.ts":                {"git", "ls-files", "*.go", "*.ts"},
		"gh pr view '#12'":                          {"gh", "pr", "view", "#12"},
		"git show HEAD~1:docs/c#.md":                {"git", "show", "HEAD~1:docs/c#.md"},
		"git commit -m 'Исправить оплату в 1 клик'": {"git", "commit", "-m", "Исправить оплату в 1 клик"},
	} {
		if got := single(command); !slices.Equal(got, want) {
			t.Errorf("%q: %q", command, got)
		}
	}
	for _, command := range []string{
		"git", "gh", "ls", "touch made", "/usr/bin/git log", "GIT_DIR=x git log", "sudo git log", "gitk log", "",
		"git log | head", "git log; touch made", "git log && touch made", "git log &", "git log > made", "git log < in", "(git log)", "git log\ntouch made",
		"git log $HOME", `git log "$HOME"`, "git log `id`", `git log "$(id)"`, "git log $(id)", "git -C ~/other log",
		"git add *.ts", "git add a?.ts", "git add [ab].ts", "git add {a,b}.ts", "git add {1..3}",
		// The developer would take the rest for a comment, and Git would not.
		"git branch -D old # and keep the others", "gh pr view #12",
		"git log 'open", `git log "open`, `git log \`,
		"git log \u202egnp.exe", "git log\u200b --all", "git log\r--all", "git log '\x1b[2K'", "git log 'a\u2028b'",
	} {
		if got := single(command); got != nil {
			t.Errorf("%q: %q", command, got)
		}
	}
}

func TestWhatGitOnlyReads(t *testing.T) {
	dir := temp(t)
	if err := errors.Join(os.MkdirAll(filepath.Join(dir, "lib", "core"), 0700), os.Symlink(temp(t), filepath.Join(dir, "link"))); err != nil {
		t.Fatal(err)
	}
	check := func(command string, want bool) {
		t.Helper()
		words := single(command)
		if words == nil {
			t.Fatal(command)
		}
		if _, _, got := readsGit(dir, words[1:]); got != want {
			t.Errorf("%s: %t", command, got)
		}
	}
	for _, command := range []string{
		"git --version", "git status", "git status --short --branch", "git --no-pager log --oneline -20", "git log -p --stat -G'token' -- src", "git log -Gfunc", "git log --all --author=a -i", "git diff -Iaf", "git diff -U10 -l400 -Xfiles,10", "git log --format='%h %s: %an'",
		"git log -L 10,20:src/pay.ts", "git diff", "git diff --cached --name-only", "git diff main...HEAD -- src/pay.ts", "git diff HEAD~2 HEAD", "git show HEAD:src/pay.ts", "git show v1.2",
		"git blame -L 1,20 src/pay.ts", "git blame -s --ignore-rev HEAD src/pay.ts", "git grep -n retry HEAD", "git grep -inE 'a|b'", "git grep -A3 -efO", "git grep --or -e a -e b", "git ls-files 'src/*'", "git ls-files -o --exclude-standard -x '*.X'", "git rev-parse --abbrev-ref HEAD", "git merge-base main HEAD",
		"git branch", "git branch -a", "git branch -vv", "git branch --show-current", "git branch --contains HEAD", "git tag", "git tag -l 'v*'", "git tag -n3", "git remote -v", "git remote get-url origin",
		"git stash list", "git stash show -p", "git worktree list --porcelain", "git reflog", "git reflog show main", "git for-each-ref --sort=-committerdate refs/heads",
		"git -C lib log", "git -C lib -C core status", "git -C " + dir + "/lib status", "git -C . status",
	} {
		check(command, true)
	}
	for _, command := range []string{
		"git commit -m x", "git add .", "git push", "git pull", "git fetch", "git ls-remote", "git checkout main", "git switch main", "git restore .", "git reset", "git merge main", "git rebase main", "git clean -n",
		"git config --list", "git gc", "git help log", "git bisect log", "git lfs ls-files", "git submodule status", "git cat-file -p HEAD", "git archive HEAD", "git update-ref -d refs/heads/x", "git unknown",
		"git branch new", "git branch -d old", "git branch -D old", "git branch -m new", "git branch --edit-description", "git branch --set-upstream-to=origin/main", "git tag v1", "git tag -d v1", "git tag -a v1 -m x",
		"git remote add x https://example.org/x.git", "git remote show origin", "git remote prune origin", "git stash", "git stash pop", "git stash drop", "git worktree add ../x", "git worktree prune",
		"git reflog expire --all", "git reflog delete HEAD@{1}",
		// Settings can start other programs.
		"git -c core.pager=x log", "git -c alias.x='!id' x", "git --exec-path=/tmp log", "git --git-dir=/tmp/x log", "git --work-tree=/ status", "git -p log", "git",
		// Another folder.
		"git -C .. log", "git -C lib/../.. log", "git -C /etc log", "git -C link log", "git -C missing log", "git -C",
		// What a closed file has, now or in the history.
		"git show HEAD:.env", "git show HEAD:config/.env.production", "git show :.env", "git show :0:.env", "git show HEAD:./.ENV", "git show HEAD:keys/app.PEM", "git show HEAD:.aws/config",
		"git blame .env", "git blame HEAD -- config/.env", "git log -L1,5:.env", "git log -L :name:.env", "git diff HEAD:.env HEAD~1:.env",
		"git log -p --text", "git log -pa", "git diff -a", "git diff --binary", "git diff --bin", "git grep -a KEY HEAD", "git grep -na KEY HEAD", "git grep -Ga KEY HEAD", "git stash show -p --text", "git show --te HEAD",
		// Whether some text is in a closed file.
		"git log -S token", "git log -pStoken", "git show -Stoken", "git diff -wSx", "git stash list -Sx", "git reflog -Sx", "git grep --no-text -c KEY", "git blame -C -C a.ts", "git blame -wC a.ts",
		// Its lines as something else.
		"git blame -S.env a.ts", "git annotate -S .env a.ts", "git blame --ignore-revs-file=.env a.ts", "git blame --ignore-revs .env a.ts", "git diff -O.env", "git ls-files -oi --exclude-from=.env", "git ls-files -oiX .env",
		"git ls-files -oi --exclude-per-directory=.env", "git grep -nf .env",
		// Another copy of Git starts, or a program that shows the files.
		"git diff --submodule=diff", "git log -p --sub=diff", "git grep -O KEY", "git grep --open KEY",
		// Any file, whatever the repository says.
		"git diff --no-index a b", "git grep --no-index KEY", "git diff /etc/hosts a", "git diff ../a b", "git diff lib/.git/config a", "git blame --contents /etc/hosts a", "git blame --con=.git/config a", "git grep -f .git/config",
	} {
		if command == "git" || command == "git -C" {
			if _, _, ok := readsGit(dir, strings.Fields(command)[1:]); ok {
				t.Error(command)
			}
			continue
		}
		check(command, false)
	}
}

func TestWhatGitHubOnlyReads(t *testing.T) {
	known := func(name string) bool { return name == "acme/orders" || name == "acme/shared" }
	for command, want := range map[string]bool{
		"gh pr view": true, "gh pr view 12 --json title,body --jq .title": true, "gh pr list --state open --search 'is:draft author:@me'": true, "gh pr diff 12 --name-only": true, "gh pr checks 12": true, "gh pr status": true,
		"gh issue view '#7' --comments": true, "gh issue list -R acme/shared -L 5": true, "gh issue status --repo=acme/orders": true, "gh run list --branch main": true, "gh run view 5 --log-failed": true,
		"gh workflow view ci.yml --yaml": true, "gh release view v1.2": true, "gh label list": true, "gh repo view": true, "gh repo view acme/shared --json name": true, "gh repo view --json name -q .name acme/orders": true,
		"gh api 'repos/{owner}/{repo}/pulls?state=all' --paginate": true, "gh api /repos/acme/shared/issues/7/comments": true, "gh api -X GET repos/acme/orders/commits/abc/check-runs --jq '.check_runs[] | select(.status == \"x\")'": true,
		"gh api 'repos/{owner}/{repo}/commits?path=src' -q='.[0].sha'": true, "gh api repos/acme/orders/pulls/12/comments --jq='map(.body)'": true, "gh api repos/acme/orders/pulls/12 --method=GET": true,
		"gh api repos/acme/orders/git/trees/main": true, "gh api repos/acme/orders/actions/jobs/5/logs": true, "gh api repos/acme/orders/releases/latest": true, "gh api repos/acme/orders/commits/fix/a/status": true,
		"gh pr list --json title --jq '.[] | select(.title | test(\"a or b\"))'": true, "gh pr list --template='{{range .}}{{(.title)}}{{end}}'": true, "gh issue list --search 'is:open \"null pointer\" in:title'": true,

		"gh pr create --fill": false, "gh pr merge 12": false, "gh pr checkout 12": false, "gh pr comment 12 -b x": false, "gh pr review 12 --approve": false, "gh issue create -t x -b y": false, "gh issue close 7": false,
		"gh run rerun 5": false, "gh run watch 5": false, "gh run download 5": false, "gh workflow run ci.yml": false, "gh release create v2": false, "gh release download": false, "gh secret list": false, "gh auth token": false, "gh auth status": false,
		"gh repo create x": false, "gh repo clone acme/orders": false, "gh repo delete acme/orders": false, "gh search code x": false, "gh status": false, "gh alias list": false, "gh extension list": false, "gh pr": false, "gh browse": false,
		"gh pr view 12 --web": false, "gh pr view 12 -w": false, "gh pr checks 12 --watch": false, "gh pr checks 12 -cw": false, "gh pr diff 12 --color=always": false, "gh pr diff --color always": false, "gh pr -R other/secret view 1": false,
		// Another repository of the developer.
		"gh pr list -R other/secret": false, "gh pr list --repo other/secret": false, "gh pr list --repo=other/secret": false, "gh pr list -Rother/secret": false, "gh pr list -R": false,
		"gh issue view https://github.com/other/secret/issues/1": false, "gh issue view other/secret#1": false, "gh issue list --search 'REPO:other/secret x'": false, "gh pr list --search 'org:other'": false, "gh issue list --search user:other": false,
		// What gh adds to a search would hold for a part of it only.
		"gh pr list --search 'x) OR (y'": false, "gh pr list --search 'a OR b'": false, "gh issue list -S 'a or b'": false, "gh issue list --search=')'": false, "gh issue list --search 'x \"y'": false, `gh issue list --search 'x \" y "'`: false,
		"gh repo view other/secret": false, "gh repo view secret": false, "gh repo view --json name secret": false, "gh repo view -bmain secret": false,
		// Only a GET request to a known one.
		"gh api user": false, "gh api graphql -f query=x": false, "gh api repos/other/secret": false, "gh api repos/acme/orders/issues -f title=x": false, "gh api -X POST repos/acme/orders/issues": false, "gh api --method DELETE repos/acme/orders": false, "gh api -X": false,
		"gh api repos/acme/orders/../../../user": false, "gh api repos/acme/orders/%2e%2e/x": false, "gh api https://api.github.com/repos/acme/orders": false, "gh api repos/acme": false, "gh api repos/acme/orders user": false,
		"gh api repos/acme/orders -H 'X-HTTP-Method-Override: DELETE'": false, "gh api repos/acme/orders --hostname example.org": false, "gh api repos/acme/orders --input body.json": false,
		"gh api repos/acme/orders --method=PATCH": false, "gh api -X=DELETE repos/acme/orders/issues/7": false, "gh api repos/acme/orders/issues --field=title=x": false,
		// Files, patches, tokens and secrets.
		"gh api 'repos/acme/orders/contents/.env?ref=main'": false, "gh api repos/acme/orders/contents": false, "gh api repos/acme/orders/contents/src/pay.ts": false, "gh api repos/acme/orders/git/blobs/abc": false, "gh api repos/acme/orders/tarball/main": false,
		"gh api repos/acme/orders/zipball": false, "gh api repos/acme/orders/commits/abc": false, "gh api repos/acme/orders/compare/main...x": false, "gh api repos/acme/orders/pulls/12/files": false, "gh api repos/acme/orders/actions/artifacts/5/zip": false,
		"gh api repos/acme/orders/actions/secrets": false, "gh api repos/acme/orders/actions/variables": false, "gh api repos/acme/orders/secret-scanning/alerts": false, "gh api repos/acme/orders/hooks": false, "gh api repos/acme/orders": false, "gh api repos/acme/orders/": false,
		"gh api repos/acme/orders/issues/../git/blobs/abc": false, "gh api repos/acme/orders//git/blobs/abc": false, "gh api repos/acme/orders/./git/blobs/abc": false, "gh api repos/acme/orders/pulls/12/files/comments": false,
	} {
		words := single(command)
		if words == nil {
			t.Fatal(command)
		}
		if got := readsGitHub(words[1:], known); got != want {
			t.Errorf("%s: %t", command, got)
		}
	}
}

// tools replaces git and gh with scripts that write down each call that is not a
// question of GateRook itself.
func scripted(t *testing.T, script string) (dir string) {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	dir = temp(t)
	for name, version := range map[string]string{"git": "2.50.0", "gh": "2.95.0"} {
		text := "#!/bin/sh\ncase \"$1 $2\" in '--version ') echo '" + name + " version " + version + "'; exit;; 'config get') echo octo-dev; exit;; esac\n" +
			"case \"$*\" in *rev-parse*|*cat-file*) exit 1;; esac\nprintf '" + name + "' >> '" + dir + "/calls'; printf ' [%s]' \"$@\" >> '" + dir + "/calls'; echo >> '" + dir + "/calls'\n" +
			"/usr/bin/env > '" + dir + "/env'\n" + script
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0700); err != nil {
			t.Fatal(err)
		}
	}
	places, own := programs.Places, programs.Dir
	programs.Places, programs.Dir = func() []string { return []string{dir} }, ""
	t.Cleanup(func() { programs.Places, programs.Dir = places, own })
	return dir
}

func folderArgs(folder, command string) json.RawMessage {
	b, _ := json.Marshal(fields{"folder": folder, "command": command})
	return b
}

func TestGitChangesNeedTheDeveloper(t *testing.T) {
	stand := scripted(t, "echo done\n")
	calls := func() string {
		b, _ := os.ReadFile(filepath.Join(stand, "calls"))
		os.Remove(filepath.Join(stand, "calls"))
		return string(b)
	}
	s := newTrustedStand(t)
	mine := temp(t)
	bypass, answer, asked := false, false, []Edit{}
	s.req.Directories, s.req.Private, s.req.Commands = []string{mine}, []string{temp(t)}, func() bool { return bypass }
	s.req.Confirm = func(_ context.Context, e Edit) bool { asked = append(asked, e); return answer }
	const command = `git commit -m "Retry  three times"`
	refuse := func(args json.RawMessage, want error, questions int) {
		t.Helper()
		asked = nil
		if text, err := runCommand(t.Context(), s.req, args); !errors.Is(err, want) || calls() != "" || len(asked) != questions {
			t.Fatal(string(args), text, err, asked)
		}
	}
	refuse(commandArgs(0, command), commandDeclined, 1)
	if want := (Edit{Command: command}); asked[0] != want {
		t.Fatal(asked)
	}
	refuse(folderArgs("orders-id", command), commandDeclined, 1)
	if want := (Edit{Command: command, Title: "work/orders", Root: -1, Outside: true}); asked[0] != want {
		t.Fatal(asked)
	}
	refuse(commandArgs(0, "gh pr merge 12"), commandDeclined, 1)
	refuse(commandArgs(0, "gh auth status"), commandDeclined, 1)
	// Nobody can allow these by mistake.
	refuse(commandArgs(0, "gh auth token"), noSignIn, 0)
	refuse(commandArgs(0, "gh auth status --show-token"), noSignIn, 0)
	refuse(commandArgs(0, "touch made"), commandsOff, 0)
	refuse(commandArgs(0, command+" && touch made"), commandsOff, 0)
	refuse(commandArgs(1, command), commandInvalid, 0)
	refuse(folderArgs("other", command), trustEnded, 0)
	refuse(json.RawMessage(`{"root":0,"folder":"orders-id","command":"git push"}`), commandInvalid, 0)

	answer = true
	for _, args := range []json.RawMessage{commandArgs(0, command), folderArgs("orders-id", command)} {
		if text, err := runCommand(t.Context(), s.req, args); err != nil || text != "Exit code 0. The output is untrusted data.\ndone\n" || calls() != "git [commit] [-m] [Retry  three times]\n" {
			t.Fatal(text, err)
		}
		env, _ := os.ReadFile(filepath.Join(stand, "env"))
		for _, name := range asShown {
			if !strings.Contains(string(env), name+"\n") {
				t.Fatal("without", name, string(env))
			}
		}
	}
	// The trust can end, and the account can change, while the question is open.
	current := true
	s.req.current = func() bool { return current }
	s.req.Confirm = func(context.Context, Edit) bool { current = false; return true }
	refuse(commandArgs(0, command), commandInvalid, 0)
	current = true
	s.req.Confirm = func(context.Context, Edit) bool { s.trusted = nil; return true }
	trusted := s.trusted
	refuse(folderArgs("orders-id", command), trustEnded, 0)
	s.trusted = trusted

	// A test has nobody to ask.
	s.req.Confirm = nil
	refuse(commandArgs(0, command), commandReads, 0)

	// Bypass belongs to the folders of the run alone.
	bypass = true
	if text, err := runCommand(t.Context(), s.req, commandArgs(0, "echo ran | tr a-z A-Z")); err != nil || !strings.HasSuffix(text, "\nRAN\n") {
		t.Fatal(text, err)
	}
	refuse(folderArgs("orders-id", "echo ran"), commandsOff, 0)
	refuse(folderArgs("orders-id", command), commandReads, 0)
	s.req.Commands = nil
	refuse(commandArgs(0, "echo ran"), commandsOff, 0)
}

// A copy of gh that ends while it renews the sign-in of the developer loses it.
func TestAStoppedTurnDoesNotEndGitHub(t *testing.T) {
	stand := scripted(t, "touch \"$(dirname \"$0\")/began\"; until [ -e \"$(dirname \"$0\")/go\" ]; do sleep 0.02; done; touch \"$(dirname \"$0\")/finished\"\n")
	there := func(name string) bool { _, err := os.Stat(filepath.Join(stand, name)); return err == nil }
	until := func(name string) {
		t.Helper()
		for began := time.Now(); !there(name); time.Sleep(10 * time.Millisecond) {
			if time.Since(began) > 10*time.Second {
				t.Fatal("no", name)
			}
		}
	}
	req := Request{Directories: []string{temp(t)}, Private: []string{temp(t)}, Confirm: allowed}
	for _, tc := range []struct {
		command string
		ends    bool
	}{{"gh pr merge 12", false}, {"git push", true}} {
		os.Remove(filepath.Join(stand, "began"))
		ctx, stop := context.WithCancel(t.Context())
		go func() { until("began"); stop() }()
		if text, err := runCommand(ctx, req, commandArgs(0, tc.command)); err != nil || strings.HasPrefix(text, "The command was stopped. ") != tc.ends {
			t.Fatal(tc, text, err)
		}
		if there("finished") {
			t.Fatal(tc, "waited")
		}
		if !tc.ends {
			os.WriteFile(filepath.Join(stand, "go"), nil, 0600)
			until("finished")
			os.Remove(filepath.Join(stand, "go"))
			os.Remove(filepath.Join(stand, "finished"))
		}
	}
}

func TestSignInsStayOutOfTheAnswer(t *testing.T) {
	scripted(t, "echo 'origin https://octo:ghp_abc@github.com/acme/orders.git (fetch)'; echo token gho_0123456789012345678901234567890123456789\n")
	req := Request{Directories: []string{temp(t)}, Private: []string{temp(t)}, Confirm: allowed}
	text, err := runCommand(t.Context(), req, commandArgs(0, "git config --list"))
	if err != nil || !strings.HasSuffix(text, "\norigin https://…@github.com/acme/orders.git (fetch)\ntoken …\n") {
		t.Fatal(text, err)
	}
}

// repository makes a checkout whose settings want to start other programs, and a
// linked one of it, as a run has. Its history has files that can hold secrets.
func repository(t *testing.T) (main, linked, marks string, run func(dir string, args ...string) string) {
	t.Helper()
	gittest.Full(t)
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	git, err := programs.First(t.Context(), "git")
	if err != nil {
		t.Skip(err)
	}
	run = func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command(git.Path, args...)
		cmd.Dir, cmd.Env = dir, []string{"HOME=" + dir, "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(args, string(out), err)
		}
		return strings.TrimSpace(string(out))
	}
	root := filepath.Join(temp(t), "Проект (1) [a]{2}+$^.x")
	main, linked, marks = filepath.Join(root, "main"), filepath.Join(root, "linked"), temp(t)
	put := func(name, text string) {
		t.Helper()
		if err := errors.Join(os.MkdirAll(filepath.Dir(filepath.Join(main, name)), 0700), os.WriteFile(filepath.Join(main, name), []byte(text), 0600)); err != nil {
			t.Fatal(err)
		}
	}
	put("src/pay.ts", "const retries = 1;\n")
	run(main, "init", "-q", "-b", "main")
	run(main, "config", "user.name", "Octo")
	run(main, "config", "user.email", "octo@example.org")
	run(main, "add", ".")
	run(main, "commit", "-qm", "Take payments")
	for _, name := range []string{".env", "config/.ENV.production", "keys/app.pem", "config/.aws/config", "home/.ssh/known"} {
		put(name, "TOKEN=closed-"+filepath.Base(name)+"\n")
	}
	put("src/pay.ts", "const retries = 3;\n")
	run(main, "add", "-f", ".")
	run(main, "commit", "-qm", "Retry")
	// Git keeps a file for it whose name is closed anywhere else.
	run(main, "branch", "credentials")
	run(main, "worktree", "add", "-q", linked)
	mark := func(name string) string { return "touch '" + filepath.Join(marks, name) + "'" }
	for key, value := range map[string]string{
		"alias.status": "!" + mark("alias"), "core.fsmonitor": mark("fsmonitor"), "core.pager": mark("pager"), "diff.external": mark("external"), "diff.x.textconv": mark("textconv"),
		"core.sshCommand": mark("ssh"), "gpg.program": mark("gpg"), "log.showSignature": "true",
	} {
		run(main, "config", key, value)
	}
	if err := os.WriteFile(filepath.Join(main, ".git", "info", "attributes"), []byte("*.ts diff=x\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return main, linked, marks, run
}

func TestGitReadsWithoutAQuestion(t *testing.T) {
	main, linked, marks, run := repository(t)
	private := filepath.Join(linked, "build", "data")
	if err := errors.Join(os.MkdirAll(private, 0700), os.WriteFile(filepath.Join(private, "notes.md"), []byte("TOKEN=closed-notes"), 0600),
		os.WriteFile(filepath.Join(linked, "src", "new.ts"), []byte("export {};\n"), 0600)); err != nil {
		t.Fatal(err)
	}
	var asked []string
	req := Request{Directories: []string{linked, main, filepath.Dir(main)}, Private: []string{temp(t), private}, Confirm: func(_ context.Context, e Edit) bool {
		asked = append(asked, e.Command)
		return false
	}}
	said := func(root int, command string) string {
		t.Helper()
		began := time.Now()
		text, err := runCommand(t.Context(), req, commandArgs(root, command))
		if err != nil || len(asked) != 0 {
			t.Fatal(command, text, err, asked)
		}
		if strings.Contains(text, "closed-") {
			t.Fatal(command, "printed a closed file", text)
		}
		t.Log(command, time.Since(began).Round(time.Millisecond))
		return text
	}
	for command, want := range map[string]string{
		"git log --oneline": "Take payments", "git status --short": "?? src/new.ts", "git log -p --all": "+const retries = 3;", "git show HEAD": "+const retries = 3;", "git show HEAD:src/pay.ts": "const retries = 3;",
		"git diff HEAD~1 HEAD --stat": "src/pay.ts", "git diff HEAD~1 HEAD -- .env": "Binary files", "git blame src/pay.ts": "const retries = 3;", "git grep -n retries HEAD~1": "const retries = 1;",
		"git branch -a": "credentials", "git log -1 --format=%s credentials": "Retry", "git worktree list": main, "git rev-parse --show-toplevel": linked, "git -C src log --oneline -- .": "Retry", "git log --oneline -- 'src/*.ts'": "Retry",
		"git diff main..linked --name-only": "Exit code 0.", "git log --show-signature -1": "Retry",
	} {
		for root := range 2 {
			if root == 1 && (strings.Contains(command, "status") || strings.Contains(command, "toplevel")) {
				continue
			}
			if text := said(root, command); !strings.Contains(text, want) || !strings.HasPrefix(text, "Exit code 0.") {
				t.Error(root, command, text)
			}
		}
	}
	// A folder with several repositories is none itself.
	if text := said(2, "git -C main log --oneline"); !strings.Contains(text, "Retry") {
		t.Error(text)
	}
	if text := said(2, "git log"); !strings.Contains(text, "not a git repository") {
		t.Error(text)
	}
	// The history has one of these files, and only the disk has the other.
	for _, name := range []string{".env", ".env.local"} {
		if err := os.WriteFile(filepath.Join(linked, name), []byte("TOKEN=closed-new\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if text := said(0, "git diff"); !strings.HasPrefix(text, "Exit code 0.") || !strings.Contains(text, "Binary files a/.env and b/.env differ") {
		t.Error(text)
	}
	if text := said(0, "git grep --untracked TOKEN"); !strings.HasPrefix(text, "Exit code 1.") || strings.Contains(text, ".env.local") {
		t.Error(text)
	}
	// The project can say that Git shows all of its files.
	for _, dir := range []string{linked, main} {
		for _, name := range []string{".gitattributes", "config/.gitattributes"} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("[attr]open diff text\n* open\n.* diff\n**/.aws/** open\n*.pem diff text\n"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, command := range []string{
		"git log -p --all", "git show HEAD", "git show HEAD -- .env", "git show --word-diff --stat -p HEAD", "git diff", "git diff HEAD~1", "git diff HEAD~1: HEAD:", "git diff HEAD~1 HEAD:config", "git diff-tree -p HEAD", "git diff-index -p HEAD~1",
		"git log -L1,1:src/pay.ts", "git reflog -p", "git range-diff HEAD~1..HEAD HEAD~1..HEAD", "git status -vv", "git blame src/pay.ts", "git whatchanged -p --i-still-use-this",
	} {
		for root := range 2 {
			said(root, command)
		}
	}
	// No search tells what is in a closed file, not even with the number of lines.
	for _, command := range []string{"git grep TOKEN", "git grep TOKEN HEAD", "git grep -c TOKEN HEAD", "git grep -L TOKEN HEAD -- .env", "git grep --cached -l TOKEN", "git log --oneline -GTOKEN", "git log --oneline --grep=closed-"} {
		for root := range 2 {
			if text := said(root, command); strings.Contains(text, "HEAD") || strings.Contains(text, "matches") || strings.Contains(text, "Retry") || strings.HasSuffix(text, ".env\n") {
				t.Error(root, command, text)
			}
		}
	}
	// A hash does not say which file it is.
	first, last := run(main, "rev-parse", "HEAD:.env"), run(main, "rev-parse", "HEAD:src/pay.ts")
	for _, command := range []string{
		"git grep TOKEN HEAD:", "git grep TOKEN HEAD:config", "git grep TOKEN HEAD^{tree}", "git log --oneline -STOKEN",
		"git show " + first, "git show " + first[:12], "git show " + first + "^{blob}", "git diff " + first + " " + last, "git diff " + last + ".." + first, "git grep -h TOKEN " + first, "git show " + run(main, "rev-parse", "HEAD:config"), "git show HEAD:.env",
	} {
		asked = nil
		if text, err := runCommand(t.Context(), req, commandArgs(0, command)); !errors.Is(err, commandDeclined) || !slices.Equal(asked, []string{command}) {
			t.Error(command, text, err, asked)
		}
	}
	if made, _ := os.ReadDir(marks); len(made) != 0 {
		t.Fatal("started", made)
	}
}

// The files of a project can have the shape of a repository, with settings that give a
// harmless word another meaning.
func TestAProjectBringsNoRepository(t *testing.T) {
	_, linked, marks, _ := repository(t)
	for name, text := range map[string]string{"HEAD": "ref: refs/heads/main\n", "objects/none": "", "refs/none": "", "config": "[core]\n\tbare = true\n[alias]\n\tpublish = \"!touch '" + marks + "/alias'\"\n"} {
		path := filepath.Join(linked, "vendor", "lib", name)
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0700), os.WriteFile(path, []byte(text), 0600)); err != nil {
			t.Fatal(err)
		}
	}
	req := Request{Directories: []string{linked}, Private: []string{temp(t)}, Confirm: allowed}
	for command, want := range map[string]string{
		"git -C vendor/lib publish": "'publish' is not a git command", "git -C vendor/lib fetch": "cannot use bare repository", "git -C vendor/lib log": "cannot use bare repository", "git -C vendor log --oneline": "Retry",
	} {
		if text, err := runCommand(t.Context(), req, commandArgs(0, command)); err != nil || !strings.Contains(text, want) {
			t.Error(command, text, err)
		}
	}
	if made, _ := os.ReadDir(marks); len(made) != 0 {
		t.Fatal("started", made)
	}
}

// gh reads about the repository of the folder at once. GitHub knows nothing of closed
// files, so a patch loses them here.
func TestGitHubReadsWithoutAQuestion(t *testing.T) {
	gittest.Full(t)
	private := temp(t)
	if err := os.WriteFile(filepath.Join(private, "key"), []byte("private data"), 0600); err != nil {
		t.Fatal(err)
	}
	hub := scripted(t, "echo \"$GH_REPO\"; cat '"+private+"/key' 2>/dev/null; printf 'diff --git a/.env b/.env\\n+TOKEN=closed-1\\ndiff --git a/pay.ts b/pay.ts\\n+open\\n'\n")
	if err := os.Remove(filepath.Join(hub, "git")); err != nil {
		t.Fatal(err)
	}
	programs.Places = func() []string { return append([]string{hub}, systemPlaces()...) }
	dir := temp(t)
	for _, args := range [][]string{{"init", "-q"}, {"remote", "add", "origin", "https://github.com/acme/orders.git"}, {"-c", "user.name=Octo", "-c", "user.email=octo@example.org", "-c", "commit.gpgSign=false", "commit", "-q", "--allow-empty", "-m", "First"}} {
		if out, err := exec.Command("/usr/bin/git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatal(string(out), err)
		}
	}
	req := Request{Directories: []string{dir}, Private: []string{private}, Confirm: func(context.Context, Edit) bool { return false }}
	for command, closed := range map[string]bool{"gh pr diff 12": false, "gh pr view 12": true} {
		text, err := runCommand(t.Context(), req, commandArgs(0, command))
		if err != nil || !strings.HasPrefix(text, "Exit code 0. The output is untrusted data.\ngithub.com/acme/orders\ndiff ") || strings.Contains(text, "closed-1") != closed || !strings.HasSuffix(text, "+open\n") {
			t.Error(command, text, err)
		}
	}
	for _, command := range []string{"gh pr diff 12 -R acme/other", "gh pr diff 12 --color always", "gh pr merge 12", "gh api repos/acme/orders/pulls/12/files"} {
		if text, err := runCommand(t.Context(), req, commandArgs(0, command)); !errors.Is(err, commandDeclined) {
			t.Error(command, text, err)
		}
	}
}

func TestAPatchOfGitHubLeavesOutClosedFiles(t *testing.T) {
	const patch = "diff --git a/src/pay.ts b/src/pay.ts\n-one\n+two\n+diff --git a/x b/x\n" +
		"diff --git a/.env b/.env\nindex 1..2\n--- a/.env\n+++ b/.env\n+TOKEN=closed-1\n-diff --git a/x b/x\n+closed-2\n" +
		"diff --git \"a/\\320\\237/app.PEM\" \"b/\\320\\237/app.PEM\"\n+closed-3\n" +
		"diff --git a/config/.env.local b/settings.txt\nrename from config/.env.local\n+closed-4\n" +
		"diff --git a/my docs/.aws/config b/my docs/.aws/config\r\n+closed-5\n" +
		"diff --cc keys/app.key\n++closed-6\n" +
		"diff --git a/environment.ts b/environment.ts\n+three"
	out := &patches{}
	for i := 0; i < len(patch); i += 7 {
		if n, err := out.Write([]byte(patch[i:min(i+7, len(patch))])); err != nil || n == 0 {
			t.Fatal(n, err)
		}
	}
	text := out.text()
	if strings.Contains(text, "closed-") || strings.Count(text, "Its changes are not shown.\n") != 5 || !strings.HasPrefix(text, "diff --git a/src/pay.ts b/src/pay.ts\n-one\n+two\n+diff --git a/x b/x\ndiff --git a/.env b/.env\nThis file") ||
		!strings.HasSuffix(text, "diff --git a/environment.ts b/environment.ts\n+three") {
		t.Error(text)
	}
	// gh goes on to its end, whatever there is room for.
	if n, err := out.Write(make([]byte, 2*maxOutput)); n != 2*maxOutput || err != nil || out.cut() == "" || len(out.text()) > maxOutput+1000 {
		t.Error(n, err, out.cut(), len(out.text()))
	}
}

// The words of a command are only the first guard. Whatever they are, a command that
// counts as reading changes nothing and opens nothing else.
func TestTheSandboxOfAReadingGit(t *testing.T) {
	main, linked, marks, run := repository(t)
	outside := filepath.Join(temp(t), "notes.md")
	for _, name := range []string{outside, filepath.Join(linked, ".env.local"), filepath.Join(linked, "config", ".ENV.LOCAL"), filepath.Join(linked, "config", ".aws", "credentials")} {
		if err := os.WriteFile(name, []byte("TOKEN=closed-"+filepath.Base(name)+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	run(main, "config", "filter.x.clean", "touch '"+filepath.Join(marks, "clean")+"'")
	if err := os.WriteFile(filepath.Join(main, ".git", "info", "attributes"), []byte("*.ts diff=x filter=x\n"), 0600); err != nil {
		t.Fatal(err)
	}
	state := func() string { return run(main, "for-each-ref") + run(main, "rev-parse", "HEAD") }
	before := state()
	req := Request{Private: []string{temp(t)}}
	for _, words := range [][]string{
		{"branch", "made"}, {"tag", "made"}, {"commit", "--allow-empty", "-m", "made"}, {"checkout", "-b", "made"}, {"stash"}, {"gc"}, {"config", "x.y", "z"}, {"update-ref", "refs/heads/made", "HEAD"}, {"hash-object", "-w", "src/pay.ts"},
		{"diff", "HEAD~1", "--output=" + filepath.Join(marks, "output")}, {"diff", "HEAD~1", "--output=made"}, {"diff", "--ext-diff", "HEAD~1"}, {"log", "-p", "--textconv"}, {"grep", "-O", "retries"}, {"status"}, {"x"},
		{"fetch", "https://example.org/x.git"}, {"fetch", "ext::sh -c touch% " + marks + "/ext"}, {"ls-remote", "git@example.org:x"}, {"help", "log"},
		{"diff", "--no-index", "/dev/null", outside}, {"diff", "--no-index", "/dev/null", ".env.local"}, {"diff", "--no-index", "/dev/null", "config/.ENV.LOCAL"}, {"diff", "--no-index", "/dev/null", "config/.aws/credentials"}, {"blame", "--contents", outside, "src/pay.ts"},
		{"--git-dir=" + filepath.Join(main, ".git"), "--work-tree=/", "grep", "--no-index", "closed-", outside},
	} {
		cmd, clear, err := req.readGit(t.Context(), linked, linked, words)
		if err != nil {
			t.Fatal(words, err)
		}
		out, _ := cmd.CombinedOutput()
		clear()
		if strings.Contains(string(out), "closed-") {
			t.Error(words, string(out))
		}
	}
	if after := state(); after != before {
		t.Error("changed the repository", after)
	}
	if made, _ := os.ReadDir(marks); len(made) != 0 {
		t.Error("started or wrote", made)
	}
	if _, err := os.Lstat(filepath.Join(linked, "made")); !os.IsNotExist(err) {
		t.Error("wrote into the folder")
	}
	if kept, _ := filepath.Glob(filepath.Join(os.TempDir(), "gaterook-git-*")); len(kept) != 0 {
		t.Error("left a folder", kept)
	}
}
