package agents

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// An agent uses git and gh in every permission mode. What only reads runs at once
// and gets no more than that. The developer decides about everything else, and sees
// the exact command. No shell reads it, so nothing hides behind the name of the
// program.

// GitGuide is what an agent is told about git and gh before its turn. It has the rules for a
// merge, so that they are the same however the developer asks for one.
const GitGuide = " Use git and gh with workspace_command, one plain command at a time. What only reads runs at once, and the developer decides about the rest. " +
	"Commit, push, merge or open a pull request only when the developer asks for it." + mergeGuide

const mergeGuide = `

When the developer asks you to merge the work into a local branch, the target, do all of it in this turn, in each repository:
1. Look at git status, git worktree list and the commits that the target has and your branch does not.
2. Commit the work on your own branch, in the style of the commits before it. Add the files by name. Leave out secrets, build output and everything that does not belong to the work.
3. If the target has newer commits, merge it into your branch, in your folder. Resolve conflicts yourself: read both sides and keep what each of them is for. Ask only when both cannot stay.
4. Run the checks that the repository wants before a merge, on the merged files, as far as you may run them. Fix what the merge broke.
5. Move the target forward to your branch. In the folder that has the target checked out, that is git merge --ff-only with your branch, which git -C reaches. If no folder has it, use git fetch . your-branch:target. If the target moved in the meantime, go back to step 3.
Other folders belong to the developer and to other agents. Leave their uncommitted changes and unfinished work alone. If those are in the way, stop and name the files.
For a merge never push, force, rebase, reset, stash or skip a hook, and never delete a branch or a worktree. Leave no merge half done.
Finish with the commit that the target has now, the checks that ran, and what is left to do.`

var (
	noProgram = errors.New("This computer has no recent copy of this program. Ask the developer to install it. Nothing ran.")
	noSignIn  = errors.New("Only the developer uses commands about a sign-in. Nothing ran.")

	// An agent can have written what a hook starts, for example a script of the
	// project. The files of a project can also have the shape of a repository, whose
	// settings give a word of a command another meaning. The developer who allows a
	// command sees neither.
	asShown = []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=core.hooksPath", "GIT_CONFIG_VALUE_0=" + os.DevNull,
		"GIT_CONFIG_KEY_1=safe.bareRepository", "GIT_CONFIG_VALUE_1=explicit"}
)

// single splits a command of git or gh into its words like a shell. It returns
// nothing for any other program, for what only a shell can carry out, and for
// characters that could disguise the command when the developer reads it.
func single(command string) []string {
	all := []rune(strings.TrimSpace(command))
	if slices.ContainsFunc(all, func(r rune) bool {
		return r != '\n' && r != '\t' && unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp)
	}) {
		return nil
	}
	var list []string
	var word []rune
	var quote rune
	begun := false
	for i := 0; i < len(all); i++ {
		c := all[i]
		switch {
		case quote != 0 && c == quote:
			quote = 0
		case quote == '\'':
			word = append(word, c)
		case c == '$' || c == '`':
			return nil
		case c == '\\':
			if i++; i == len(all) {
				return nil
			}
			if quote != 0 && !strings.ContainsRune("\"\\$`\n", all[i]) {
				word = append(word, c)
			}
			// The end of a line only continues the command.
			if all[i] != '\n' {
				word, begun = append(word, all[i]), true
			}
		case quote != 0:
			word = append(word, c)
		case c == '\'' || c == '"':
			quote, begun = c, true
		case c == ' ' || c == '\t':
			if begun {
				list, word, begun = append(list, string(word)), nil, false
			}
		case strings.ContainsRune("|&;<>()\n*?[", c) || (c == '~' || c == '#') && !begun || c == '{' && expands(all[i:]):
			return nil
		default:
			word, begun = append(word, c), true
		}
	}
	if quote != 0 {
		return nil
	}
	if begun {
		list = append(list, string(word))
	}
	if len(list) < 2 || list[0] != "git" && list[0] != "gh" {
		return nil
	}
	return list
}

// expands tells whether a shell makes several words of a brace. It leaves those of
// Git alone, such as HEAD@{1}.
func expands(rest []rune) bool {
	inner, _, _ := strings.Cut(string(rest), "}")
	return strings.Contains(inner, ",") || strings.Contains(inner, "..")
}

// programsFor finds the copy of git or gh to start. gh starts git as well.
func programsFor(ctx context.Context, name string) ([]programs.Program, error) {
	first, err := programs.First(ctx, "git")
	if name == "git" {
		return []programs.Program{first}, err
	}
	hub, e := github.Program(ctx)
	if e != nil || err != nil {
		return []programs.Program{hub}, e
	}
	return []programs.Program{hub, first}, nil
}

// changing prepares a command of git or gh with the rights that Bypass gives. The
// login shell only sets the variables of the developer. It never reads the command
// as text of its own.
func changing(req Request, at place, tools []programs.Program, words []string, env ...string) starter {
	return func(ctx context.Context) (*exec.Cmd, func(), error) {
		line := append([]string{"/bin/zsh", "-lc", `PATH="$0$PATH" exec "$@"`, folders(tools), tools[0].Path}, words[1:]...)
		cmd, clear, err := confined(ctx, req, at.dir, tools, line...)
		if err == nil {
			cmd.Env = append(cmd.Env, env...)
		}
		return cmd, clear, err
	}
}

// allows asks the developer about exactly one command.
func (r Request) allows(ctx context.Context, at place, words []string, command string) error {
	if words[0] == "gh" && words[1] == "auth" && !slices.Equal(words[2:], []string{"status"}) {
		return noSignIn
	}
	if r.Confirm == nil {
		return commandReads
	}
	if !r.Confirm(ctx, Edit{Title: at.name, Command: command, Root: at.root, Outside: at.root < 0}) {
		return commandDeclined
	}
	return nil
}

// reading prepares a command that only reads. For any other there is no start.
func (r Request) reading(ctx context.Context, at place, tools []programs.Program, words []string) running {
	if words[0] == "git" {
		folder, rest, ok := readsGit(at.dir, words[1:])
		// The rules of the sandbox take no quotation mark.
		if !ok || strings.Contains(at.dir, `"`) || gitPrints.MatchString(rest[0]) && git.Unnamed(ctx, folder, rest...) {
			return running{}
		}
		return running{out: new(head), hint: " It could change nothing, and files that can hold secrets, such as .env, were closed to it.",
			start: func(ctx context.Context) (*exec.Cmd, func(), error) { return r.readGit(ctx, at.dir, folder, rest) }}
	}
	own := sync.OnceValue(func() []string { return r.repositories(ctx, at) })
	if !readsGitHub(words[1:], func(name string) bool {
		return slices.ContainsFunc(own(), func(known string) bool { return strings.EqualFold(known, name) })
	}) || len(own()) == 0 {
		return running{}
	}
	var out kept = new(tail)
	if words[1] == "pr" && words[2] == "diff" {
		out = &patches{}
	}
	return running{out: out, start: func(ctx context.Context) (*exec.Cmd, func(), error) {
		cmd, clear, err := confined(ctx, r, at.dir, tools, append([]string{tools[0].Path}, words[1:]...)...)
		if err == nil {
			cmd.Env = append(cmd.Env, "GH_REPO=github.com/"+own()[0])
		}
		return cmd, clear, err
	}}
}

// repositories names the GitHub repositories that gh may read without a question:
// the one of the folder first, then those of the run. Without the first there is none.
func (r Request) repositories(ctx context.Context, at place) []string {
	first, err := git.GitHubScope(ctx, at.dir)
	if err != nil {
		return nil
	}
	list := []string{first}
	for i, dir := range r.Directories {
		if i != at.root {
			if name, err := git.GitHubScope(ctx, dir); err == nil {
				list = append(list, name)
			}
		}
	}
	return list
}

var (
	// Subcommands that only read. The sandbox holds them to it.
	gitReads = regexp.MustCompile(`^(?:--version|annotate|blame|check-ignore|cherry|count-objects|describe|diff|diff-(?:files|index|tree)|for-each-ref|grep|log|ls-files|ls-tree|` +
		`merge-base|name-rev|range-diff|reflog|rev-list|rev-parse|shortlog|show|show-branch|show-ref|status|version|whatchanged)$`)
	// Others only read when this word comes first, or none.
	gitLists = map[string]*regexp.Regexp{
		"branch":   regexp.MustCompile(`^(?:|-[alrv]+|--(?:all|column|contains|format|list|merged|no-contains|no-merged|points-at|remotes|show-current|sort|verbose)(?:=.*)?)$`),
		"tag":      regexp.MustCompile(`^(?:|-l|-n\d*|--(?:column|contains|format|list|merged|no-contains|no-merged|points-at|sort)(?:=.*)?)$`),
		"remote":   regexp.MustCompile(`^(?:|-v|--verbose|get-url)$`),
		"stash":    regexp.MustCompile(`^(?:list|show)$`),
		"worktree": regexp.MustCompile(`^list$`),
	}
	gitChanges = regexp.MustCompile(`^reflog (?:delete|drop|expire|write)$`)
	// Subcommands that print what is in files.
	gitPrints = regexp.MustCompile(`^(?:annotate|blame|diff|diff-(?:files|index|tree)|grep|log|range-diff|reflog|show|stash|status|whatchanged)$`)
	// The options with which a subcommand prints a closed file, or one outside of the
	// history, tells whether some text is in it, or reads it as a list. Git takes the
	// beginning of a long option for all of it.
	gitWhole = regexp.MustCompile(`^(?:(?:annotate|blame) (?:-[^-L]*[CS]|--(?:con|ignore-revs|te))|` +
		`(?:diff|diff-(?:files|index|tree)|log|range-diff|reflog|show|stash|whatchanged) (?:-[^-GILX]*[aOS]|--(?:bi|no-in|su[^=]*=d|te))|` +
		`grep (?:-[^-ABCem]*[afO]|--(?:no-in|no-te|op|te))|ls-files (?:-[^-x]*X|--exclude-[fp]))`)
	// Those of them that ask another program about a file.
	gitPatches = regexp.MustCompile(`^(?:annotate|blame|diff|diff-(?:files|index|tree)|log|show|stash|whatchanged)$`)
)

// readsGit tells whether a command of git only reads what an agent may see. It
// returns the folder that the command names, and the words after that.
func readsGit(dir string, words []string) (folder string, rest []string, ok bool) {
	folder = dir
	for len(words) > 1 && strings.HasPrefix(words[0], "-") {
		if words[0] == "--no-pager" || words[0] == "-P" || words[0] == "--no-optional-locks" {
			words = words[1:]
			continue
		}
		if words[0] != "-C" {
			return "", nil, false
		}
		if folder = filepath.Join(folder, words[1]); filepath.IsAbs(words[1]) {
			folder = filepath.Clean(words[1])
		}
		words = words[2:]
	}
	if real, err := filepath.EvalSymlinks(folder); err != nil || real != folder || folder != dir && !inside(folder, dir) || len(words) == 0 {
		return "", nil, false
	}
	command, first := words[0], ""
	if len(words) > 1 {
		first = words[1]
	}
	if lists := gitLists[command]; lists != nil && !lists.MatchString(first) || lists == nil && !gitReads.MatchString(command) || gitChanges.MatchString(command+" "+first) {
		return "", nil, false
	}
	blame := command == "blame" || command == "annotate"
	for _, word := range words[1:] {
		parts := strings.FieldsFunc(word, func(r rune) bool { return r == '/' || r == ':' })
		switch {
		case gitWhole.MatchString(command + " " + word),
			// A colon stands before the name of a file in a commit.
			(blame || strings.Contains(word, ":")) && slices.ContainsFunc(parts, secret),
			// Outside of a repository this compares any two files.
			command == "diff" && (filepath.IsAbs(word) || slices.Contains(parts, "..") || slices.ContainsFunc(parts, func(p string) bool { return strings.EqualFold(p, ".git") })):
			return "", nil, false
		}
	}
	switch {
	case command == "grep":
		// A search passes over the closed files, and does not say what it found there.
		words = slices.Insert(slices.Clone(words), 1, "-I")
	case gitPatches.MatchString(command):
		// A setting of the repository can name a program that compares two files or turns
		// one into text.
		at := 1
		if command == "stash" {
			at = 2
		}
		words = slices.Insert(slices.Clone(words), at, "--no-ext-diff", "--no-textconv")
	}
	return folder, words, true
}

var (
	ghReads = regexp.MustCompile(`^(?:(?:pr|issue|run|workflow|release) (?:view|list)|pr (?:diff|checks|status)|issue status|label list|repo view)$`)
	// An address, a full reference and a search can lead to other repositories. gh adds
	// the repository to a search, and an alternative or a parenthesis could leave it out.
	ghElsewhere = regexp.MustCompile(`(?i)://|[\w.-]/[\w.-]+#\d|\b(?:repo|org|user|owner):|[()\\]|\bor\b|^[^"]*(?:"[^"]*"[^"]*)*"[^"]*$`)
	ghAddress   = regexp.MustCompile(`^[\w.,:@=&?+/{}-]+$`)
	ghShapes    = []string{"--jq", "-q", "--template", "-t"}
	// What the API tells about a repository without what is in its files. Others of its
	// addresses return a file, a patch, a whole copy, a token for one or a secret that
	// GitHub has found.
	ghTells = regexp.MustCompile(`^(?:(?:branches|check-runs|check-suites|comments|deployments|issues|labels|milestones|releases|statuses|tags)(?:/.+)?|` +
		`commits(?:/.+/(?:check-runs|check-suites|comments|pulls|status|statuses))?|pulls(?:/\d+(?:/(?:comments|commits|reviews)(?:/.+)?)?)?|` +
		`git/(?:commits|matching-refs|ref|refs|tags|trees)/.+|actions/(?:jobs|runs|workflows)(?:/.+)?)$`)
)

// readsGitHub tells whether a command of gh only reads, and names no other
// repository than the known ones.
func readsGitHub(words []string, known func(string) bool) bool {
	if len(words) < 2 {
		return false
	}
	if words[0] == "api" {
		return readsAPI(words[1:], known)
	}
	if !ghReads.MatchString(words[0] + " " + words[1]) {
		return false
	}
	for i := 2; i < len(words); i++ {
		name, value, joined := strings.Cut(words[i], "=")
		long, short := strings.HasPrefix(name, "--"), strings.HasPrefix(name, "-") && !strings.HasPrefix(name, "--")
		switch {
		// They only shape the answer.
		case slices.Contains(ghShapes, name):
			if !joined {
				i++
			}
		case ghElsewhere.MatchString(words[i]):
			return false
		case name == "--repo" && joined:
			if !known(value) {
				return false
			}
		case words[i] == "--repo" || words[i] == "-R":
			if i++; i == len(words) || !known(words[i]) {
				return false
			}
		// They open the browser of the developer, wait for as long as something runs, or
		// disguise the names in a patch.
		case name == "--web" || name == "--watch" || name == "--color" || short && strings.ContainsAny(name, "Rw"):
			return false
		// A single word is a repository here, also one of the developer's own by its
		// name alone. Each option has a value.
		case words[0] == "repo" && (long && !joined || short && len(name) == 2):
			i++
		case words[0] == "repo" && (short || !long && !known(name)):
			return false
		}
	}
	return true
}

// readsAPI admits a GET request to an address of a known repository.
func readsAPI(words []string, known func(string) bool) bool {
	address := ""
	for i := 0; i < len(words); i++ {
		name, value, joined := strings.Cut(words[i], "=")
		if method := name == "--method" || name == "-X"; method || slices.Contains(ghShapes, name) {
			if !joined {
				if i++; i == len(words) {
					return false
				}
				value = words[i]
			}
			if method && value != "GET" {
				return false
			}
		} else if !slices.Contains([]string{"--paginate", "--slurp", "--include", "-i", "--silent"}, words[i]) {
			if address != "" || strings.HasPrefix(name, "-") {
				return false
			}
			address = words[i]
		}
	}
	path, _, _ := strings.Cut(strings.TrimPrefix(address, "/"), "?")
	parts := strings.SplitN(path, "/", 4)
	return ghAddress.MatchString(address) && len(parts) == 4 && parts[0] == "repos" && (parts[1] == "{owner}" && parts[2] == "{repo}" || known(parts[1]+"/"+parts[2])) &&
		ghTells.MatchString(parts[3]) && !slices.Contains(strings.Split(parts[3], "/"), "..")
}

// patches keeps the beginning of a patch that gh prints, without the changes in closed
// files. Git leaves those out by itself.
type patches struct{ head }

func (p *patches) Write(b []byte) (int, error) {
	p.head.Write(b)
	return len(b), nil
}

func (p *patches) text() string {
	var shown strings.Builder
	open := true
	for line := range strings.Lines(p.head.text()) {
		// Each line of a file has a sign before it, so no file can begin another one.
		if strings.HasPrefix(line, "diff --") {
			if open = !slices.ContainsFunc(strings.FieldsFunc(line, func(r rune) bool { return strings.ContainsRune("/\" \r\n", r) }), secret); !open {
				shown.WriteString(line + "This file can hold secrets. Its changes are not shown.\n")
			}
		}
		if open {
			shown.WriteString(line)
		}
	}
	return shown.String()
}

// What only reads can start nothing but Git, change nothing and reach nobody. The
// folders are where package managers keep programs and their libraries.
const readPolicy = `(version 1)
(deny default)
(import "system.sb")
(allow process-fork)
(allow file-read-metadata)
(allow sysctl-read)
(allow file-read* file-map-executable (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt") (subpath "/opt/homebrew/lib")
  (subpath "/usr/local/Cellar") (subpath "/usr/local/opt") (subpath "/usr/local/lib") (subpath "/opt/local/lib") (subpath "/nix/store"))
`

// maxTracked is how many files the rules of a sandbox can name without a delay.
const maxTracked = 300

// readGit prepares a command of git in a folder inside dir. Files that can hold
// secrets stay closed there, and a diff leaves out what is in them.
func (r Request) readGit(ctx context.Context, dir, folder string, words []string) (*exec.Cmd, func(), error) {
	work, err := os.MkdirTemp("", "gaterook-git-*")
	if err != nil {
		return nil, nil, err
	}
	clear := func() { os.RemoveAll(work) }
	var names []string
	for _, name := range closed("*") {
		names = append(names, ":(glob)**/"+name, ":(glob)**/"+name+"/**")
	}
	var reader git.Reading
	if work, err = filepath.EvalSymlinks(work); err == nil {
		reader, err = git.Reader(ctx, dir, folder, names, words...)
	}
	// Others tell where the records of the repository are, and would name the copy.
	if err == nil && gitPrints.MatchString(words[0]) {
		err = reader.Enforce(ctx, work, hidden())
	}
	if err != nil {
		clear()
		return nil, nil, err
	}
	rules := policy{text: readPolicy}
	for _, path := range reader.Programs {
		rules.rule("(allow process-exec file-read* file-map-executable (literal (param %q)))", path)
	}
	rules.rule("(allow file-read* (subpath (param %q)))", work)
	rules.rule("(allow file-read* (subpath (param %q)))", dir)
	rules.text += "(deny file-read-data (regex #\"^" + regexp.QuoteMeta(dir) + "/(.*/)?(" + strings.Join(closed("[^/]*"), "|") + ")(/|$)\"))\n"
	// Git compares the files that it tracks with the history. What is in them stays
	// out of the answer there and here alike.
	for i, path := range reader.Tracked {
		if i < maxTracked && !strings.ContainsAny(path, "\"\\") {
			rules.text += "(allow file-read-data (literal \"" + path + "\"))\n"
		}
	}
	for _, private := range r.Private {
		if real, err := filepath.EvalSymlinks(private); err == nil && inside(real, dir) {
			rules.rule("(deny file-read* file-read-data (subpath (param %q)))", real)
		}
	}
	// Git needs its own records complete, whatever the names in them are.
	for _, path := range reader.Places {
		rules.rule("(allow file-read* file-read-data (subpath (param %q)))", path)
	}
	cmd := rules.command(ctx, append([]string{reader.Path}, reader.Args[1:]...)...)
	cmd.Dir, cmd.Env = reader.Dir, reader.Env
	return cmd, clear, nil
}

// hidden is the list of attributes with which a diff leaves out the closed files.
func hidden() string {
	list := ""
	for _, name := range closed("*") {
		list += name + " -diff\n**/" + name + "/** -diff\n"
	}
	return list
}

// closed spells the names of the files and folders that can hold secrets in every
// way that the disk accepts. rest matches the other part of a name.
func closed(rest string) []string {
	spelled := func(name string) string {
		return regexp.MustCompile(`[a-z]`).ReplaceAllStringFunc(regexp.QuoteMeta(name), func(c string) string { return "[" + c + strings.ToUpper(c) + "]" })
	}
	list := []string{spelled(".env") + rest}
	for _, name := range closedNames {
		list = append(list, spelled(name))
	}
	for _, ending := range closedEndings {
		list = append(list, rest+spelled(ending))
	}
	return list
}
