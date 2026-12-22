package trackers

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// adf is a node of a text in Jira. The renderer gets the lines that it shows and sends new ones back.
type adf struct {
	Type    string          `json:"type"`
	Version int             `json:"version,omitempty"`
	Text    string          `json:"text,omitempty"`
	Attrs   map[string]any  `json:"attrs,omitempty"`
	Marks   json.RawMessage `json:"marks,omitempty"`
	Content []adf           `json:"content,omitempty"`
}

// plain keeps the lists of a document, so its steps and acceptance criteria stay apart.
func (a adf) plain() string {
	var lines []string
	for _, block := range a.Content {
		lines = append(lines, block.rows()...)
	}
	return strings.Join(lines, "\n")
}

// rows returns the lines that a block of a document shows. A picture or a rule has none.
func (a adf) rows() []string {
	text := a.lines(0)
	if text == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}

func (a adf) lines(depth int) string {
	if depth > 64 {
		return ""
	}
	var b strings.Builder
	b.WriteString(a.Text)
	for i, child := range a.Content {
		text := child.lines(depth + 1)
		switch a.Type {
		case "bulletList":
			text = item("- ", text)
		case "orderedList":
			text = item(strconv.Itoa(a.order()+i)+". ", text)
		case "taskList":
			if child.Type == "taskItem" {
				box := "- [ ] "
				if child.Attrs["state"] == "DONE" {
					box = "- [x] "
				}
				text = item(box, text)
			}
		}
		b.WriteString(text)
	}
	attr := func(key string) string { v, _ := a.Attrs[key].(string); return v }
	switch a.Type {
	case "mention", "emoji", "status":
		b.WriteString(attr("text"))
	case "date":
		if ms, err := strconv.ParseInt(attr("timestamp"), 10, 64); err == nil {
			b.WriteString(time.UnixMilli(ms).UTC().Format(time.DateOnly))
		}
	case "inlineCard":
		b.WriteString(attr("url"))
	case "blockCard", "embedCard":
		b.WriteString(attr("url") + "\n")
	case "hardBreak", "heading", "paragraph", "codeBlock", "caption", "taskItem", "decisionItem":
		b.WriteByte('\n')
	}
	return b.String()
}

// order is the number of the first item in an ordered list.
func (a adf) order() int {
	if n, ok := a.Attrs["order"].(float64); ok {
		return int(n)
	}
	return 1
}

// item puts the marker of a list before the text and moves the lines below it to the right.
func item(marker, text string) string {
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	return marker + strings.Join(lines, "\n"+strings.Repeat(" ", len(marker))) + "\n"
}

// document writes plain text for Jira. The lines of a list become a real one, which plain reads back.
func document(text string) adf { return adf{}.revise(text) }

func paragraph(line string) adf {
	p := adf{Type: "paragraph"}
	if line != "" {
		p.Content = []adf{{Type: "text", Text: line}}
	}
	return p
}

var listed = regexp.MustCompile(`^(- |([1-9][0-9]{0,8})\. )\S`)

// blocks turns new lines into paragraphs and lists.
func blocks(lines []string, depth int) []adf {
	var out []adf
	next := 0 // the number that continues the ordered list above
	for len(lines) > 0 {
		line := lines[0]
		lines = lines[1:]
		match := listed.FindStringSubmatch(line)
		if match == nil || depth > 8 {
			out = append(out, paragraph(line))
			continue
		}
		marker, list, order := match[1], adf{Type: "bulletList"}, 0
		if match[2] != "" {
			order, _ = strconv.Atoi(match[2])
			list = adf{Type: "orderedList", Attrs: map[string]any{"order": float64(order)}}
		}
		indent := strings.Repeat(" ", len(marker))
		var below []string
		for len(lines) > 0 && strings.HasPrefix(lines[0], indent) {
			below = append(below, lines[0][len(indent):])
			lines = lines[1:]
		}
		if len(out) == 0 || out[len(out)-1].Type != list.Type || order != next {
			out = append(out, list)
		}
		last := &out[len(out)-1]
		content := append([]adf{paragraph(line[len(marker):])}, blocks(below, depth+1)...)
		last.Content = append(last.Content, adf{Type: "listItem", Content: content})
		if next = 0; order > 0 {
			next = order + 1
		}
	}
	return out
}
