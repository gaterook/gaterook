package agents

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync/atomic"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// PlanTool shows the developer the plan of the work. Apps can have such a list of their own,
// but most of them share it with nobody.
const PlanTool = "workspace_plan"

// NextTool lets an agent say what the developer can do next with one click.
const NextTool = "workspace_next"

// NextStep is one offer. The label is the message that a click sends.
type NextStep struct {
	Label  string `json:"label"`
	Detail string `json:"detail,omitempty"`
}

// Next is what an agent says about the time after its turn.
type Next struct {
	Steps []NextStep
	// Actions names what GateRook can do that fits now, the most useful first. It is nil when
	// the agent did not say, and empty while its work is not ready for any of them.
	Actions []string
}

// The actions that an agent can name. A name grants nothing: the window shows an action only
// while it is possible, and each waits for a press of the developer and has checks of its own.
var nextActions = []string{"test_on_dev", "merge", "pull_request", "code_review", "push", "check_production"}

// More offers than that are a list to read and no quick way on.
const maxNext, maxNextLabel, maxNextDetail = 3, 120, 200

// PlanGuide asks for a plan, so that the developer can follow the work without reading
// the conversation.
const PlanGuide = " Before you change any file, show the developer a short plan of your steps with " + PlanTool +
	", a few words for each step in the language of the conversation. Send it again whenever you start a step or finish one. " +
	"If you have no " + PlanTool + ", use your own plan or to-do tool."

// onePlan keeps to the plan that the agent shows with our tool. An app can keep a list of its
// own beside it, and the developer follows one of them.
func onePlan(emit func(Event)) (others func(Event), planned func([]PlanStep) error) {
	var shown atomic.Bool
	others = func(ev Event) {
		if ev.Kind != "plan" || !shown.Load() {
			emit(ev)
		}
	}
	planned = func(steps []PlanStep) error {
		shown.Store(true)
		emit(Event{Kind: "plan", Plan: steps})
		return nil
	}
	return others, planned
}

// NextGuide says when to name what fits next. A conversation of Codex keeps the tools that it began with.
const NextGuide = " At the end of each turn that changed, tested or merged the work, call " + NextTool + " once. " +
	"In actions name the buttons of GateRook that fit now, by what the developer asked for and what you have done already. " +
	"For example, leave out test_on_dev after you have tested the work on Dev, and put pull_request first if they want one. " +
	"In steps offer what else is useful, such as a check that you could not run. The developer sends a step with a click, so write each as a short request to you, " +
	"in the language of the conversation. Leave out commits, merges, pushes and pull requests there, because they are actions. " +
	"If " + NextTool + " takes no actions, give it only steps. If you have no " + NextTool + ", go on without it."

// FinishGuide takes the place of NextGuide where GateRook goes on by itself after the turn.
const FinishGuide = " GateRook goes on with your work by itself after your turn: another agent tests it on your branch, you get what that finds, and tested work goes on to its merge. " +
	"So call " + NextTool + " only when you stop before the work is done, with an empty list of actions, and say in steps what is left for you to do. " +
	"Never name a check there that somebody else makes, a test on Dev, a review or a merge. A question to the developer is a question and no step."

func (r Request) nextGuide() string {
	if r.Finishes {
		return FinishGuide
	}
	return NextGuide
}

// guided tells whether the turn is work on files, which has a plan and next steps.
func (r Request) guided() bool {
	return r.Suggest != nil && !r.ReadOnly && !r.Once && len(r.Directories) > 0
}

var (
	badPlan = errors.New("Check the arguments: steps has at least one entry, and each has a step in words and a status of pending, in_progress or completed. The plan stays as it was.")
	badNext = errors.New("Check the arguments: actions has up to three different names from its list, and steps up to three entries, each with a label of its own in one short line. " +
		"Without an action, name in steps what is left. The developer sees nothing of it.")
	noSteps  = errors.New("This turn has no plan and no next steps. Go on without them.")
	mainOnly = errors.New("Only the main agent keeps the plan and offers next steps. Put it in your answer instead.")
)

func planTool(add func(name, desc string, props fields, required ...string)) {
	step := fields{"type": "object", "additionalProperties": false, "required": []string{"step", "status"}, "properties": fields{
		"step":   fields{"type": "string", "minLength": 1},
		"status": fields{"type": "string", "enum": []string{"pending", "in_progress", "completed"}},
	}}
	add(PlanTool, "Show the developer the plan of your work and how far it is. Send the whole list each time, with one step in progress while you work.",
		fields{"steps": fields{"type": "array", "items": step, "minItems": 1, "maxItems": 50}}, "steps")
}

func nextTool(add func(name, desc string, props fields, required ...string)) {
	step := fields{"type": "object", "additionalProperties": false, "required": []string{"label"}, "properties": fields{
		"label":  fields{"type": "string", "minLength": 1, "maxLength": maxNextLabel},
		"detail": fields{"type": "string", "maxLength": maxNextDetail},
	}}
	add(NextTool, "Say what the developer can do next. Call it once, near the end of your turn. "+
		"actions names up to three buttons of GateRook that fit now, the most useful first. The first one becomes the main button, and the ones that you leave out stay in a menu. "+
		"An empty list says that the work is not ready for any of them, so name in steps what is left. "+
		"steps has up to three requests to you. A click sends the label to you as the developer's message, and detail says in one line what the step does.",
		fields{
			"actions": fields{"type": "array", "items": fields{"type": "string", "enum": nextActions}, "maxItems": maxNext, "description": "test_on_dev: you test the work on Dev. It fits when Dev can show something that you have not tested there yet. " +
				"merge: you merge the work into the local branch that the run started from. pull_request: the developer opens a pull request. " +
				"code_review: you read the changes once more for risks. It fits a large or delicate change. push: you push merged work to its remote. " +
				"check_production: you check work that is released on Production, by reading only."},
			"steps": fields{"type": "array", "items": step, "maxItems": maxNext},
		}, "actions")
}

// keepPlan shows the plan that the agent sent.
func keepPlan(req Request, args json.RawMessage) (string, error) {
	var p struct {
		Steps []struct{ Step, Status string }
	}
	if !req.guided() || req.planned == nil {
		return "", noSteps
	}
	if ipc.Decode(args, &p) != nil {
		return "", badPlan
	}
	steps := make([]PlanStep, 0, len(p.Steps))
	for _, s := range p.Steps {
		if !slices.Contains([]string{"pending", "in_progress", "completed"}, s.Status) {
			return "", badPlan
		}
		steps = append(steps, PlanStep{s.Step, s.Status})
	}
	if steps = planSteps(steps); len(steps) == 0 {
		return "", badPlan
	}
	return "The developer sees the plan.", req.planned(steps)
}

// offerNext hands what fits next to the run. The developer reads the steps as plain text, so
// each has one line and no characters that could disguise it. An action is only a name.
func offerNext(req Request, args json.RawMessage) (string, error) {
	var p Next
	if !req.guided() {
		return "", noSteps
	}
	if ipc.Decode(args, &p) != nil || len(p.Steps)+len(p.Actions) == 0 || len(p.Steps) > maxNext || len(p.Actions) > maxNext {
		return "", badNext
	}
	for i, name := range p.Actions {
		if !slices.Contains(nextActions, name) || slices.Contains(p.Actions[:i], name) {
			return "", badNext
		}
	}
	known := map[string]bool{}
	for i, step := range p.Steps {
		step = NextStep{OneLine(step.Label, maxNextLabel), OneLine(step.Detail, maxNextDetail)}
		if step.Label == "" || known[strings.ToLower(step.Label)] {
			return "", badNext
		}
		known[strings.ToLower(step.Label)], p.Steps[i] = true, step
	}
	return "The developer sees them when your turn ends.", req.Suggest(p)
}
