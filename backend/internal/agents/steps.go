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

// NextTool lets an agent offer what the developer can ask for next with one click.
const NextTool = "workspace_next"

// NextStep is one offer. The label is the message that a click sends.
type NextStep struct {
	Label  string `json:"label"`
	Detail string `json:"detail,omitempty"`
}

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

// NextGuide says when to offer next steps. A conversation of Codex keeps the tools that it began with.
const NextGuide = " When you finish work and something useful is left, such as a check that you could not run, call " + NextTool +
	" near the end of your turn with up to three next steps. The developer sends one with a click, so write each as a short request to you, " +
	"in the language of the conversation. Leave out commits, merges, pushes and pull requests, because GateRook offers them itself. " +
	"Offer nothing when nothing is left. If you have no " + NextTool + ", go on without it."

// guided tells whether the turn is work on files, which has a plan and next steps.
func (r Request) guided() bool {
	return r.Suggest != nil && !r.ReadOnly && !r.Once && len(r.Directories) > 0
}

var (
	badPlan  = errors.New("Check the arguments: steps has at least one entry, and each has a step in words and a status of pending, in_progress or completed. The plan stays as it was.")
	badNext  = errors.New("Check the arguments: steps has one to three entries, and each has a label of its own in one short line. Nothing was offered.")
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
	add(NextTool, "Offer the developer up to three next steps below your last message. A click sends the label to you as the developer's message. "+
		"detail says in one line what the step does. Call it once, near the end of your turn.",
		fields{"steps": fields{"type": "array", "items": step, "minItems": 1, "maxItems": maxNext}}, "steps")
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

// offerNext hands the offers to the run. The developer reads them as plain text, so each
// has one line and no characters that could disguise it.
func offerNext(req Request, args json.RawMessage) (string, error) {
	var p struct{ Steps []NextStep }
	if !req.guided() {
		return "", noSteps
	}
	if ipc.Decode(args, &p) != nil || len(p.Steps) == 0 || len(p.Steps) > maxNext {
		return "", badNext
	}
	known := map[string]bool{}
	for i, step := range p.Steps {
		step = NextStep{OneLine(step.Label, maxNextLabel), OneLine(step.Detail, maxNextDetail)}
		if step.Label == "" || known[strings.ToLower(step.Label)] {
			return "", badNext
		}
		known[strings.ToLower(step.Label)], p.Steps[i] = true, step
	}
	return "The developer sees them when your turn ends.", req.Suggest(p.Steps)
}
