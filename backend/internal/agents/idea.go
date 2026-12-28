package agents

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// IdeaTool tells GateRook what could be better in a project. Only a turn in which Assist looks
// around, or tests the work of another agent, is offered it. An idea starts nothing: the
// developer sees it in one line, and decides.
const IdeaTool = "workspace_idea"

// Idea is one thing that an agent has noticed.
type Idea struct {
	Kind  string
	Title string
	// Fact is what it saw or measured, and Why what that means for somebody.
	Fact, Why string
	// Done is what will be true at the end.
	Done []string
	// URL is the page that it is about.
	URL string
	// Picture keeps the last picture of the browser with it.
	Picture bool
	// Small is a change of a few lines that nobody has to decide about.
	Small bool
	// Gone is the ID of an earlier idea whose fact is not true any more. It has nothing else.
	Gone string
}

// How long the parts of an idea can be. The title has to fit into a button.
const (
	maxIdeaTitle = 60
	maxIdeaFact  = 140
	maxIdeaText  = 400
	maxIdeaDone  = 5
)

var noIdeas = errors.New("Nobody collects ideas in this conversation. Nothing was recorded.")

func ideaTool(add func(name, desc string, props fields, required ...string)) {
	text := func(most int, description string) fields {
		return fields{"type": "string", "maxLength": most, "description": description}
	}
	add(IdeaTool, "Tell the developer about one thing that is worth their time in this project, or, with gone, that an earlier idea is no longer true. "+
		"Report only what you have seen yourself and could show again. Never report a matter of taste, what stands in a ticket already, or a guess. "+
		"Another agent checks it, and only then the developer sees its title in one line.",
		fields{
			"kind":    fields{"type": "string", "enum": assist.Kinds(), "description": "broken: errors, failing requests, dead links, wrong results. slow: a page or a query that takes long or got slower. unfinished: missing tests, empty states, old flags. coming: certificates, known holes, versions near their end. better: accessibility, search previews, a feature that users would miss."},
			"title":   text(maxIdeaTitle, "What to do, as a short instruction, such as: Show the amount of a partial refund"),
			"fact":    text(maxIdeaFact, "What you saw or measured, with a number or a name, such as: The page opens in 2.8 s, last week in 0.9 s"),
			"why":     text(maxIdeaText, "One or two sentences: who notices it, and what it costs them."),
			"done":    fields{"type": "array", "minItems": 1, "maxItems": maxIdeaDone, "items": fields{"type": "string"}, "description": "What will be true at the end, as acceptance criteria."},
			"url":     text(500, "The address of the page that it is about."),
			"picture": fields{"type": "boolean", "description": "true when your last screenshot in the browser shows it."},
			"small":   fields{"type": "boolean", "description": "true only for a safe change of a few lines that nobody has to decide about, such as a dead link or a missing label."},
			"gone":    text(40, "The ID of an earlier idea whose fact is no longer true. Leave everything else out then."),
		})
}

// passIdea hands an idea to GateRook. The developer reads it, and an agent works by it later, so
// every part is one line of plain text.
func passIdea(req Request, args json.RawMessage) (string, error) {
	if req.Notice == nil {
		return "", noIdeas
	}
	var i Idea
	if ipc.Decode(args, &i) != nil {
		return "", errors.New("The arguments do not fit the description of the tool. Nothing was recorded.")
	}
	if err := i.clean(); err != nil {
		return "", err
	}
	return req.Notice(i)
}

func (i *Idea) clean() error {
	wrong := func(what string) error { return fmt.Errorf("Check %s. Nothing was recorded.", what) }
	if i.Gone != "" {
		if len(i.Gone) > 40 || i.Kind+i.Title+i.Fact+i.Why+i.URL != "" || len(i.Done) > 0 || i.Picture || i.Small {
			return wrong("gone: it takes the ID of an earlier idea and nothing else")
		}
		return nil
	}
	line := func(text *string, most int) bool {
		whole := OneLine(*text, 2*maxIdeaText)
		*text = OneLine(*text, most)
		return *text != "" && *text == whole
	}
	switch {
	case !slices.Contains(assist.Kinds(), i.Kind):
		return wrong("kind")
	case !line(&i.Title, maxIdeaTitle):
		return wrong(fmt.Sprintf("title: one line of up to %d characters", maxIdeaTitle))
	case !line(&i.Fact, maxIdeaFact):
		return wrong(fmt.Sprintf("fact: one line of up to %d characters", maxIdeaFact))
	case !line(&i.Why, maxIdeaText):
		return wrong(fmt.Sprintf("why: up to %d characters", maxIdeaText))
	case len(i.Done) == 0 || len(i.Done) > maxIdeaDone:
		return wrong(fmt.Sprintf("done: one to %d criteria", maxIdeaDone))
	}
	for n := range i.Done {
		if !line(&i.Done[n], maxIdeaText/2) {
			return wrong(fmt.Sprintf("criterion %d", n+1))
		}
	}
	if i.URL != "" {
		u, err := url.Parse(i.URL)
		if err != nil || u.User != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" || len(i.URL) > 500 || !utf8.ValidString(i.URL) || strings.ContainsAny(i.URL, " \n\\") {
			return wrong("url: a full http or https address")
		}
	}
	return nil
}
