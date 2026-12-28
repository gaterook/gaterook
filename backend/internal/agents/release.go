package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// ReleaseTool tells GateRook what the next release of a project has. Only a conversation in
// which Assist prepares one is offered it. It starts nothing: the developer reads the plan, and
// a press of theirs carries it out.
const ReleaseTool = "workspace_release"

// ReleasePlan is what an agent has found out about a release.
type ReleasePlan struct {
	// Before is the version that runs now, and Version the one that this would be.
	Before  string          `json:"before"`
	Version string          `json:"version"`
	Changes []ReleaseChange `json:"changes"`
	// Todo is what only a person can do.
	Todo   []ReleaseTodo  `json:"todo"`
	Checks []ReleaseCheck `json:"checks"`
	Notes  []string       `json:"notes"`
	// Steps are the commands that release it, and Back those that take it back.
	Steps []ReleaseStep `json:"steps"`
	Back  []ReleaseStep `json:"back"`
	// Question is what nobody has written down about the way of a release.
	Question string `json:"question"`
}

type ReleaseChange struct {
	Title string `json:"title"`
	// Ref is a ticket or a commit.
	Ref string `json:"ref,omitempty"`
	// Look says why a person should look at this one.
	Look string `json:"look,omitempty"`
}

type ReleaseTodo struct {
	Title string `json:"title"`
	Why   string `json:"why"`
}

type ReleaseCheck struct {
	Title  string `json:"title"`
	Result string `json:"result"`
	Failed bool   `json:"failed,omitempty"`
}

type ReleaseStep struct {
	Title string `json:"title"`
	// Root is the folder of the run whose commit the command gets.
	Root    int    `json:"root"`
	Command string `json:"command"`
}

const (
	maxReleaseText = 300
	maxReleaseStep = 2000
)

func releaseTool(add func(name, desc string, props fields, required ...string), count int) {
	text := fields{"type": "string"}
	list := func(most int, props fields, required ...string) fields {
		return fields{"type": "array", "maxItems": most, "items": fields{"type": "object", "properties": props, "required": required, "additionalProperties": false}}
	}
	root := fields{"type": "integer", "minimum": 0, "maximum": max(count-1, 0)}
	steps := list(12, fields{"title": text, "root": root, "command": text}, "title", "root", "command")
	add(ReleaseTool, "Tell GateRook what the next release has, once you have checked it. Call it once at the end. It releases nothing: the developer reads it, and only a press of theirs carries out the steps. "+
		"before is the version that runs now, empty when nobody can tell, and version the next one, both as in a tag and without further words, such as 1.4.0. "+
		"changes has one row for each change, with its ticket or commit in ref. look says in a few words why a person should look at it, for example because clients get other answers. Leave it out for the others. "+
		"todo has what only a person can do before the release, such as a value that Production lacks. checks has what you have carried out, each with what you saw. failed is true only for what has to keep this release back: a check of the repository that fails, or something that these changes make worse. What was wrong before them as well is no failure of this release. notes are for users of the project, one sentence each. "+
		"steps has the exact commands that release exactly this commit, in their order, and back those that take the release back. Each is one line for zsh, and starts in a clean checkout of the commit of its root, on no branch and without installed packages. Push this commit as HEAD:main and never as main, which can have moved on by then. "+
		"question asks in one short sentence how the project is released when neither its files nor the developer say so. Leave steps empty then.",
		fields{"before": text, "version": text, "changes": list(100, fields{"title": text, "ref": text, "look": text}, "title"), "todo": list(20, fields{"title": text, "why": text}, "title", "why"),
			"checks": list(40, fields{"title": text, "result": text, "failed": fields{"type": "boolean"}}, "title", "result"), "notes": fields{"type": "array", "maxItems": 30, "items": text}, "steps": steps, "back": steps, "question": text},
		"version", "changes", "checks", "notes", "steps")
}

var noRelease = errors.New("Nobody prepares a release in this conversation. Nothing was recorded.")

// passRelease hands the plan to GateRook. The developer reads every line of it before a press,
// so none may have characters that could disguise it.
func passRelease(req Request, args json.RawMessage) (string, error) {
	var p ReleasePlan
	if req.Release == nil {
		return "", noRelease
	}
	if ipc.Decode(args, &p) != nil {
		return "", errors.New("The arguments do not fit the description of the tool. Nothing was recorded.")
	}
	if err := p.clean(len(req.Directories)); err != nil {
		return "", err
	}
	if err := req.Release(p); err != nil {
		return "", err
	}
	return "Recorded. The developer sees it now. End with one sentence about the state of this release.", nil
}

// plainCommand has one line, and nothing that a person could not see in it.
func plainCommand(command string) bool {
	return strings.TrimSpace(command) != "" && len(command) <= maxReleaseStep && utf8.ValidString(command) && !strings.ContainsFunc(command, func(r rune) bool {
		return unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) || unicode.IsSpace(r) && r != ' '
	})
}

func (p *ReleasePlan) clean(folders int) error {
	wrong := func(what string) error {
		return fmt.Errorf("Check %s. Nothing was recorded.", what)
	}
	line := func(text *string) bool {
		*text = OneLine(*text, maxReleaseText)
		return *text != ""
	}
	line(&p.Before)
	line(&p.Question)
	if !line(&p.Version) || len(p.Version) > 60 {
		return wrong("version")
	}
	if len(p.Changes) == 0 || len(p.Changes) > 100 || len(p.Todo) > 20 || len(p.Checks) > 40 || len(p.Notes) > 30 || len(p.Steps) > 12 || len(p.Back) > 12 {
		return wrong("the number of rows: there have to be changes, and none of the lists may be longer than the tool allows")
	}
	if len(p.Steps) == 0 && p.Question == "" {
		return wrong("steps: name the commands of the release, or ask for them with question")
	}
	for i := range p.Changes {
		c := &p.Changes[i]
		line(&c.Ref)
		line(&c.Look)
		if !line(&c.Title) {
			return wrong(fmt.Sprintf("the title of change %d", i+1))
		}
	}
	for i := range p.Todo {
		if t := &p.Todo[i]; !line(&t.Title) || !line(&t.Why) {
			return wrong(fmt.Sprintf("title and why of todo %d", i+1))
		}
	}
	for i := range p.Checks {
		if c := &p.Checks[i]; !line(&c.Title) || !line(&c.Result) {
			return wrong(fmt.Sprintf("title and result of check %d", i+1))
		}
	}
	for i := range p.Notes {
		if !line(&p.Notes[i]) {
			return wrong(fmt.Sprintf("note %d", i+1))
		}
	}
	for name, steps := range map[string][]ReleaseStep{"steps": p.Steps, "back": p.Back} {
		for i := range steps {
			s := &steps[i]
			if !line(&s.Title) || s.Root < 0 || s.Root >= folders || !plainCommand(s.Command) {
				return wrong(fmt.Sprintf("row %d of %s: a title, a root and a command in one line without invisible characters", i+1, name))
			}
		}
	}
	return nil
}

// stepTime is for one command of a release, which can wait for a deployment.
const stepTime = 45 * time.Minute

// RunStep carries out one command that the developer has confirmed word for word, in the
// sandbox of Bypass. It returns the end of its output.
func RunStep(ctx context.Context, private []string, dir, command string) (output string, err error) {
	if runtime.GOOS != "darwin" || len(private) == 0 || !plainCommand(command) {
		return "", commandUnknown
	}
	limited, cancel := context.WithTimeout(ctx, stepTime)
	defer cancel()
	// The developer has agreed to this very command, so it opens whatever it names.
	home, err := os.UserHomeDir()
	if err != nil {
		return "", commandUnknown
	}
	cmd, clear, err := confined(limited, Request{Directories: []string{dir}, Private: private, Given: []string{home}}, dir, nil, "/bin/zsh", "-lc", command)
	if err != nil {
		return "", commandUnknown
	}
	defer clear()
	manageGroup(cmd)
	cmd.Cancel, cmd.WaitDelay = func() error { return askGroup(cmd) }, time.Second
	out := new(tail)
	cmd.Stdout, cmd.Stderr = out, out
	if err = cmd.Start(); err != nil {
		return "", commandUnknown
	}
	err = cmd.Wait()
	endGroup(cmd)
	output = signIns.ReplaceAllString(out.text(), "${1}…${2}")
	var failed *exec.ExitError
	switch {
	case limited.Err() != nil && ctx.Err() == nil:
		return output, errors.New("it took longer than 45 minutes")
	case ctx.Err() != nil:
		return output, ctx.Err()
	case errors.As(err, &failed):
		return output, fmt.Errorf("exit code %d", failed.ExitCode())
	case err != nil:
		return output, commandUnknown
	}
	return output, nil
}
