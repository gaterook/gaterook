package agents

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// What one card with questions holds, in characters. MaxAnswer is enough for all options.
const (
	maxQuestions = 12
	maxQuestion  = 4000
	maxOptions   = 16
	maxOption    = 800
	MaxAnswer    = 16000
)

// unseen tells an agent why nobody has answered.
const unseen = "GateRook cannot show these questions, so the developer has not seen them. Ask them in the text of your reply."

// showable tells whether a card can hold these questions.
func showable(questions []Question) bool {
	fits := func(text string, limit int) bool {
		return strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= limit
	}
	ids := map[string]bool{}
	for _, q := range questions {
		if ids[q.ID] || !fits(q.ID, 128) || !fits(q.Title, maxQuestion) || len(q.Options) > maxOptions ||
			slices.ContainsFunc(q.Options, func(o string) bool { return !fits(o, maxOption) }) {
			return false
		}
		ids[q.ID] = true
	}
	return len(questions) > 0 && len(questions) <= maxQuestions
}

// oneLine is an option as the card shows it. The answer to a question that takes several
// of them has each on a line of its own.
func oneLine(option string) string { return strings.Join(strings.Fields(option), " ") }

// picks finds the options in an answer by their position. The rest are the developer's
// own words.
func (q Question) picks(answer string) (chosen []int, own string) {
	if answer = strings.TrimSpace(answer); !q.Multiple {
		if i := slices.Index(q.Options, answer); i >= 0 {
			return []int{i}, ""
		}
		return nil, answer
	}
	var words []string
	for line := range strings.Lines(answer) {
		line = strings.TrimSpace(line)
		if i := slices.Index(q.Options, line); i >= 0 {
			chosen = append(chosen, i)
		} else if line != "" {
			words = append(words, line)
		}
	}
	slices.Sort(chosen)
	return slices.Compact(chosen), strings.Join(words, "\n")
}

// An agent that suggests an option writes so into its text.
var suggestion = regexp.MustCompile(`(?im)^[ \t]*\(recommended\)[ \t:]*|[ \t]*\(recommended\)[ \t]*$`)

// Unmarked is an answer without the mark of a suggested option.
func Unmarked(answer string) string { return suggestion.ReplaceAllString(answer, "") }

// offer adds an option and what the agent says about it. The developer answers with the
// option, so a long explanation is left out.
func (q *Question) offer(option, note string) {
	if utf8.RuneCountInString(note) > maxOption {
		note = ""
	}
	q.Options, q.Details = append(q.Options, option), append(q.Details, note)
}

// consult asks the developer for whoever acts. The answer counts only for the same account.
func (r Request) consult(ctx context.Context, actor string, questions []Question) (map[string]string, error) {
	if !r.current() {
		return nil, accountChanged
	}
	answers, err := r.by(actor).Ask(ctx, questions)
	if err == nil && (ctx.Err() != nil || !r.current()) {
		err = accountChanged
	}
	return answers, err
}

// askCursor shows the questions of Cursor. It takes back nothing but its options, so own
// words go with a skip, and all the other answers with them.
func (s *acpSession) askCursor(ctx context.Context, actor string, raw []byte) (fields, error) {
	skip := func(reason string) (fields, error) {
		return fields{"outcome": fields{"outcome": "skipped", "reason": reason}}, nil
	}
	var p struct {
		Questions []struct {
			ID, Prompt    string
			Options       []struct{ ID, Label string }
			AllowMultiple bool
		}
	}
	if json.Unmarshal(raw, &p) != nil {
		return skip(unseen)
	}
	questions := make([]Question, len(p.Questions))
	for i, q := range p.Questions {
		questions[i] = Question{ID: q.ID, Title: q.Prompt, Options: []string{}, Multiple: q.AllowMultiple}
		for _, o := range q.Options {
			questions[i].Options = append(questions[i].Options, oneLine(o.Label))
		}
	}
	if !showable(questions) {
		return skip(unseen)
	}
	answers, err := s.req.consult(ctx, actor, questions)
	if err != nil {
		return nil, err
	}
	selected, said, free := []fields{}, "Developer response:", false
	for i, q := range questions {
		chosen, own := q.picks(answers[q.ID])
		ids := make([]string, len(chosen))
		for n, at := range chosen {
			ids[n] = p.Questions[i].Options[at].ID
		}
		selected = append(selected, fields{"questionId": q.ID, "selectedOptionIds": ids})
		said += "\n" + q.Title + "\n" + answers[q.ID]
		free = free || own != ""
	}
	if free {
		return skip(said)
	}
	return fields{"outcome": fields{"outcome": "answered", "answers": selected}}, nil
}

// acpField is a value that a form of ACP asks for.
type acpField struct {
	ID                               string `json:"-"`
	Type, Title, Description, Format string
	Enum                             []string
	OneOf                            []acpChoice
	Items                            struct {
		Enum  []string
		AnyOf []acpChoice
	}
}

// acpChoice is a value that a field offers, with its words for the developer.
type acpChoice struct{ Const, Title string }

func (f acpField) offers() []acpChoice {
	if f.Type == "boolean" {
		return []acpChoice{{"true", "Yes"}, {"false", "No"}}
	}
	values := slices.Concat(f.OneOf, f.Items.AnyOf)
	for _, name := range slices.Concat(f.Enum, f.Items.Enum) {
		values = append(values, acpChoice{name, name})
	}
	return values
}

// typed tells whether the developer writes the value.
func (f acpField) typed() bool {
	return len(f.offers()) == 0 && slices.Contains([]string{"string", "number", "integer"}, f.Type)
}

// fill turns an answer into a value of the field.
func (f acpField) fill(chosen []int, own string) any {
	values := []string{}
	for _, i := range chosen {
		values = append(values, f.offers()[i].Const)
	}
	var number json.Number
	switch {
	case f.Type == "array":
		return values
	case len(values) > 0 && f.Type == "boolean":
		return values[0] == "true"
	case len(values) > 0:
		return values[0]
	case f.Type != "string" && json.Unmarshal([]byte(own), &number) == nil:
		return number
	}
	return own
}

// acpForm reads the fields of a form in the order that the app gave them. Beside a field
// with options there can be one for own words, with the same name and _other. Those come
// apart, by the name of the first.
func acpForm(properties []byte) (form []acpField, own map[string]string, ok bool) {
	d := json.NewDecoder(bytes.NewReader(properties))
	if start, _ := d.Token(); start != json.Delim('{') {
		return nil, nil, false
	}
	var all []acpField
	options := map[string]bool{}
	for d.More() {
		name, _ := d.Token()
		id, named := name.(string)
		f := acpField{ID: id}
		if !named || d.Decode(&f) != nil || f.Format != "" || !f.typed() && len(f.offers()) == 0 {
			return nil, nil, false
		}
		options[id] = !f.typed()
		all = append(all, f)
	}
	own = map[string]string{}
	for _, f := range all {
		if field, other := strings.CutSuffix(f.ID, "_other"); other && f.typed() && options[field] {
			own[field] = f.ID
		} else {
			form = append(form, f)
		}
	}
	return form, own, true
}

// askForm shows a form of ACP, one question for each field.
func (s *acpSession) askForm(ctx context.Context, actor string, raw []byte) (fields, error) {
	var p struct {
		Mode, Message   string
		RequestedSchema struct {
			Type       string
			Properties json.RawMessage
		}
	}
	declined := fields{"action": "decline"}
	refused := declined
	if s.spec.id == "antigravity" {
		// It would tell its model that the developer has skipped the questions. Without a
		// result it writes them into the conversation instead.
		refused = nil
	}
	if json.Unmarshal(raw, &p) != nil || p.Mode != "form" || p.RequestedSchema.Type != "object" {
		return refused, nil
	}
	form, other, ok := acpForm(p.RequestedSchema.Properties)
	if s.spec.id == "antigravity" {
		// Its message only counts the questions, whose names q1 to q12 come sorted as words.
		p.Message = ""
		slices.SortStableFunc(form, func(a, b acpField) int {
			return cmp.Or(len(a.ID)-len(b.ID), strings.Compare(a.ID, b.ID))
		})
		// The call of a subagent begins with its conversation.
		if conversation, _, found := strings.Cut(actor, ":"); found {
			actor = conversation
		}
	}
	questions := make([]Question, len(form))
	for i, f := range form {
		title := strings.TrimSpace(strings.Join([]string{p.Message, f.Title, f.Description}, "\n"))
		questions[i] = Question{ID: f.ID, Title: title, Options: []string{}, Multiple: f.Type == "array"}
		for _, v := range f.offers() {
			questions[i].Options = append(questions[i].Options, oneLine(cmp.Or(v.Title, v.Const)))
		}
	}
	if !ok || !showable(questions) {
		return refused, nil
	}
	answers, err := s.req.consult(ctx, actor, questions)
	if err != nil {
		return nil, err
	}
	content := fields{}
	for i, q := range questions {
		chosen, own := q.picks(answers[q.ID])
		if len(q.Options) > 0 && own != "" {
			if other[q.ID] == "" {
				return declined, nil
			}
			content[other[q.ID]] = own
		}
		if len(q.Options) == 0 || len(chosen) > 0 {
			content[q.ID] = form[i].fill(chosen, own)
		}
	}
	return fields{"action": "accept", "content": content}, nil
}

// askGuide sends an agent to its question tool. A question in the text of an answer has no
// card, and the run looks finished.
func askGuide(tool string) string {
	return " When you need an answer from the developer, ask with " + tool + " and offer options where you can. " +
		"The developer answers there, and you go on. A question in the text of your answer ends your turn instead."
}

// AskTool lets an app ask the developer that has no such tool of its own. Cursor knows one,
// but offers it to no model in a session like this.
const AskTool = "workspace_ask"

// asks tells whether the turn gets the tool of GateRook for its questions.
func (r Request) asks() bool { return r.Ask != nil && r.Agent == "cursor" }

func askTool() fields {
	text := fields{"type": "string"}
	question := fields{"type": "object", "additionalProperties": false, "required": []string{"question"}, "properties": fields{
		"question": text, "options": fields{"type": "array", "items": text, "maxItems": maxOptions}, "multiple": fields{"type": "boolean"},
	}}
	return fields{"type": "function", "name": AskTool, "description": "Ask the developer and wait for the answers. Put all questions into one call. " +
		"options are short answers to choose from, and multiple allows several of them. The developer can always answer in their own words.",
		"inputSchema": fields{"type": "object", "additionalProperties": false, "required": []string{"questions"}, "properties": fields{
			"questions": fields{"type": "array", "items": question, "minItems": 1, "maxItems": maxQuestions},
		}}}
}

// askDeveloper carries out one call of the tool.
func askDeveloper(ctx context.Context, req Request, args json.RawMessage) (string, error) {
	var p struct {
		Questions []struct {
			Question string
			Options  []string
			Multiple bool
		}
	}
	if !req.asks() || req.current == nil {
		return "", unavailable
	}
	if ipc.Decode(args, &p) != nil {
		return "", errors.New(unseen)
	}
	questions := make([]Question, len(p.Questions))
	for i, q := range p.Questions {
		questions[i] = Question{ID: strconv.Itoa(i + 1), Title: q.Question, Options: []string{}, Multiple: q.Multiple}
		for _, option := range q.Options {
			questions[i].Options = append(questions[i].Options, oneLine(option))
		}
	}
	if !showable(questions) {
		return "", errors.New(unseen)
	}
	answers, err := req.Ask(ctx, questions)
	if err == nil && (ctx.Err() != nil || !req.current()) {
		err = accountChanged
	}
	if err != nil {
		return "", err
	}
	said := "Developer response:"
	for _, q := range questions {
		said += "\n" + q.Title + "\n" + answers[q.ID]
	}
	return said, nil
}

// claudeAsk is the tool with which Claude Code asks the developer. It waits for a
// permission, and the answers come back with that.
const claudeAsk = "AskUserQuestion"

func (r Request) askClaude(ctx context.Context, actor string, input json.RawMessage) fields {
	deny := func(message string) fields { return fields{"behavior": "deny", "message": message} }
	var asked struct {
		Questions []struct {
			Question    string
			Options     []struct{ Label, Description string }
			MultiSelect bool
		}
	}
	var updated map[string]any
	if json.Unmarshal(input, &asked) != nil || json.Unmarshal(input, &updated) != nil {
		return deny(unseen)
	}
	questions := make([]Question, len(asked.Questions))
	for i, q := range asked.Questions {
		item := Question{ID: strconv.Itoa(i), Title: q.Question, Options: []string{}, Multiple: q.MultiSelect}
		for _, o := range q.Options {
			item.offer(oneLine(o.Label), o.Description)
		}
		questions[i] = item
	}
	if !showable(questions) {
		return deny(unseen)
	}
	answers, err := r.consult(ctx, actor, questions)
	if err != nil {
		return deny(err.Error())
	}
	said := map[string]string{}
	for i, q := range questions {
		chosen, own := q.picks(answers[q.ID])
		var words []string
		for _, at := range chosen {
			words = append(words, asked.Questions[i].Options[at].Label)
		}
		if own != "" {
			words = append(words, own)
		}
		said[q.Title] = strings.Join(words, ", ")
	}
	updated["answers"] = said
	return fields{"behavior": "allow", "updatedInput": updated}
}
