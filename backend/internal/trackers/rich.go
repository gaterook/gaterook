package trackers

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// token is a part of a text with its formatting. The page shows it with the templates that it has for
// Markdown and Jira ADF, so no raw HTML from a tracker ever reaches the renderer.
type token struct {
	Type       string    `json:"type,omitempty"`
	Text       string    `json:"text,omitempty"`
	Href       string    `json:"href,omitempty"`
	Title      string    `json:"title,omitempty"`
	Lang       string    `json:"lang,omitempty"`
	Tone       string    `json:"tone,omitempty"`
	Align      string    `json:"align,omitempty"`
	File       string    `json:"file,omitempty"`
	MediaType  string    `json:"mediaType,omitempty"`
	Size       int64     `json:"size,omitempty"`
	Depth      int       `json:"depth,omitempty"`
	Start      int       `json:"start,omitempty"`
	Colspan    int       `json:"colspan,omitempty"`
	Rowspan    int       `json:"rowspan,omitempty"`
	Ordered    bool      `json:"ordered,omitempty"`
	Checked    bool      `json:"checked,omitempty"`
	HeaderCell bool      `json:"headerCell,omitempty"`
	Tokens     []token   `json:"tokens,omitempty"`
	Items      []token   `json:"items,omitempty"`
	Header     []token   `json:"header,omitempty"`
	Rows       [][]token `json:"rows,omitempty"`
}

const (
	// Deeper blocks show as lines. The page stops at 24 levels, and a block takes no more than one of them.
	richDepth   = 12
	richColumns = 64
	richCells   = 2000
	// The texts of one answer, and its remaining parts besides their formatting.
	textRoom  = 600000
	otherRoom = 20000
)

// rich returns a text with its formatting, or nothing when its lines already show all of it.
func (a adf) rich() []token {
	return a.richWith(nil)
}

func (a adf) richWith(media *mediaMap) []token {
	blocks := a.blocks(0, media)
	if slices.ContainsFunc(blocks, func(b token) bool {
		return b.Type != "paragraph" || b.Align != "" || slices.ContainsFunc(b.Tokens, func(t token) bool { return t.Type != "text" && t.Type != "br" })
	}) {
		return blocks
	}
	return nil
}

func (a adf) blocks(depth int, media *mediaMap) []token {
	var out []token
	for _, block := range a.Content {
		out = append(out, block.block(depth, media)...)
	}
	return out
}

func (a adf) blockAlign() string {
	var marks []struct {
		Type  string
		Attrs struct{ Align string }
	}
	if len(a.Marks) == 0 || json.Unmarshal(a.Marks, &marks) != nil {
		return ""
	}
	for _, m := range marks {
		if m.Type == "alignment" && (m.Attrs.Align == "center" || m.Attrs.Align == "end") {
			return m.Attrs.Align
		}
	}
	return ""
}

func (a adf) block(depth int, media *mediaMap) []token {
	attr := func(key string) string { v, _ := a.Attrs[key].(string); return v }
	if depth >= richDepth {
		return a.asLines()
	}
	switch a.Type {
	case "paragraph", "caption":
		if text := a.inline(media); len(text) > 0 {
			return []token{{Type: "paragraph", Align: a.blockAlign(), Tokens: text}}
		}
		return nil
	case "heading":
		if text := a.inline(media); len(text) > 0 {
			return []token{{Type: "heading", Depth: min(max(a.number("level"), 1), 6), Align: a.blockAlign(), Tokens: text}}
		}
		return nil
	case "bulletList", "orderedList", "taskList":
		return []token{a.list(depth, media)}
	case "decisionList":
		var items []token
		for _, child := range a.Content {
			if child.Type == "decisionItem" {
				items = append(items, token{Type: "decision_item", Tokens: child.inline(media)})
			}
		}
		if len(items) == 0 {
			return nil
		}
		return []token{{Type: "decision_list", Items: items}}
	case "codeBlock":
		return []token{{Type: "code", Lang: attr("language"), Text: strings.TrimSuffix(a.lines(0), "\n")}}
	case "blockquote":
		return []token{{Type: "blockquote", Tokens: a.blocks(depth+1, media)}}
	case "panel":
		return []token{{Type: "panel", Tone: jiraPanelTone(attr("panelType")), Tokens: a.blocks(depth+1, media)}}
	case "expand", "nestedExpand":
		title := strings.TrimSpace(attr("title"))
		if title == "" {
			title = "Details"
		}
		return []token{{Type: "expand", Title: title, Tokens: a.blocks(depth+1, media)}}
	case "layoutSection":
		var cols []token
		for _, child := range a.Content {
			if child.Type == "layoutColumn" {
				cols = append(cols, token{Type: "layout_column", Tokens: child.blocks(depth+1, media)})
			}
		}
		if len(cols) == 0 {
			return nil
		}
		return []token{{Type: "layout", Items: cols}}
	case "layoutColumn":
		return a.blocks(depth+1, media)
	case "mediaSingle":
		var items []token
		var caption []token
		for _, child := range a.Content {
			switch child.Type {
			case "media":
				items = append(items, child.mediaToken(media))
			case "caption":
				caption = append(caption, child.inline(media)...)
			}
		}
		if len(items) == 0 {
			return nil
		}
		return []token{{Type: "media_single", Items: items, Tokens: caption}}
	case "mediaGroup":
		var items []token
		for _, child := range a.Content {
			if child.Type == "media" {
				items = append(items, child.mediaToken(media))
			}
		}
		if len(items) == 0 {
			return nil
		}
		return []token{{Type: "media_group", Items: items}}
	case "media":
		return []token{{Type: "media_single", Items: []token{a.mediaToken(media)}}}
	case "blockCard", "embedCard":
		if u := safeWebURL(attr("url")); u != "" {
			return []token{{Type: "card", Href: u, Title: cardLabel(u)}}
		}
		return a.asLines()
	case "rule":
		return []token{{Type: "hr"}}
	case "table":
		if table, ok := a.table(depth, media); ok {
			return []token{table}
		}
	}
	return a.asLines()
}

func (a adf) mediaToken(media *mediaMap) token {
	attr := func(key string) string { v, _ := a.Attrs[key].(string); return v }
	kind := attr("type")
	alt := strings.TrimSpace(attr("alt"))
	if kind == "external" {
		if u := safeWebURL(attr("url")); u != "" {
			label := alt
			if label == "" {
				label = cardLabel(u)
			}
			return token{Type: "media", MediaType: "external", Href: u, Text: label}
		}
		return token{Type: "media", MediaType: "external", Text: alt}
	}
	if kind == "link" {
		if u := safeWebURL(attr("url")); u != "" {
			label := alt
			if label == "" {
				label = cardLabel(u)
			}
			return token{Type: "media", MediaType: "link", Href: u, Text: label}
		}
	}
	if f, ok := media.resolve(attr("id"), alt); ok {
		label := alt
		if label == "" {
			label = f.Name
		}
		return token{Type: "media", File: f.ID, Text: label, Title: f.Name, MediaType: f.Type, Size: f.Size}
	}
	return token{Type: "media", MediaType: "file", Text: alt}
}

func (a adf) list(depth int, media *mediaMap) token {
	list := token{Type: "list", Ordered: a.Type == "orderedList"}
	if list.Ordered {
		list.Start = a.order()
	}
	for _, child := range a.Content {
		item := token{Type: "list_item"}
		switch child.Type {
		case "taskItem":
			item.Tokens = []token{{Type: "checkbox", Checked: child.Attrs["state"] == "DONE"}, {Type: "text", Tokens: child.inline(media)}}
		case "listItem":
			item.Tokens = child.blocks(depth+1, media)
			// The first line stays beside its marker, as in a list without space between its items.
			if len(item.Tokens) > 0 && item.Tokens[0].Type == "paragraph" && item.Tokens[0].Align == "" {
				item.Tokens[0].Type = "text"
			}
		default: // A list in a list of tasks stands beside the items, not in one of them.
			below := child.block(depth+1, media)
			if n := len(list.Items); n > 0 {
				list.Items[n-1].Tokens = append(list.Items[n-1].Tokens, below...)
				continue
			}
			item.Tokens = below
		}
		list.Items = append(list.Items, item)
	}
	return list
}

// table keeps cell spans (colspan and rowspan), header cells, and block content within safe limits.
func (a adf) table(depth int, media *mediaMap) (token, bool) {
	table := token{Type: "table"}
	total := 0
	for i, row := range a.Content {
		var cells []token
		titles := 0
		rowWidth := 0
		for _, cell := range row.Content {
			colspan := max(cell.number("colspan"), 1)
			rowspan := max(cell.number("rowspan"), 1)
			if total += colspan * rowspan; rowWidth+colspan > richColumns || total > richCells {
				return token{}, false
			}
			rowWidth += colspan
			isHeader := cell.Type == "tableHeader"
			if isHeader {
				titles++
			}
			entry := token{
				Tokens: cell.cell(depth+1, media),
			}
			if colspan > 1 {
				entry.Colspan = colspan
			}
			if rowspan > 1 {
				entry.Rowspan = rowspan
			}
			if isHeader && i > 0 {
				entry.HeaderCell = true
			}
			cells = append(cells, entry)
		}
		if i == 0 && len(row.Content) > 0 && titles == len(row.Content) {
			table.Header = cells
		} else {
			table.Rows = append(table.Rows, cells)
		}
	}
	return table, true
}

// cell keeps rich block formatting (lists, code, panels, media, multiple paragraphs) inside table cells.
// A single plain paragraph stays inline so compact tables match Markdown tables cleanly.
func (a adf) cell(depth int, media *mediaMap) []token {
	blocks := a.blocks(depth, media)
	if len(blocks) == 1 && blocks[0].Type == "paragraph" && blocks[0].Align == "" {
		return blocks[0].Tokens
	}
	return blocks
}

// asLines shows a block the way its lines are edited.
func (a adf) asLines() []token {
	var text []token
	for i, row := range a.rows() {
		if i > 0 {
			text = append(text, token{Type: "br"})
		}
		if row != "" {
			text = append(text, token{Type: "text", Text: row})
		}
	}
	if text == nil {
		return nil
	}
	return []token{{Type: "paragraph", Tokens: text}}
}

func (a adf) inline(media *mediaMap) []token {
	var out []token
	attr := func(n adf, key string) string { v, _ := n.Attrs[key].(string); return v }
	for _, node := range a.Content {
		switch node.Type {
		case "hardBreak":
			out = append(out, token{Type: "br"})
		case "inlineCard":
			if u := safeWebURL(attr(node, "url")); u != "" {
				out = append(out, token{Type: "inline_card", Href: u, Text: cardLabel(u)})
			} else if raw := attr(node, "url"); raw != "" {
				out = append(out, token{Type: "text", Text: raw})
			}
		case "mediaInline":
			out = append(out, node.mediaToken(media))
		case "mention":
			if label := strings.TrimSpace(attr(node, "text")); label != "" {
				out = append(out, token{Type: "mention", Text: label})
			}
		case "status":
			if label := strings.TrimSpace(attr(node, "text")); label != "" {
				out = append(out, token{Type: "status", Text: label, Tone: jiraStatusTone(attr(node, "color"))})
			}
		case "date":
			if ms, err := strconv.ParseInt(attr(node, "timestamp"), 10, 64); err == nil {
				out = append(out, token{Type: "date", Text: time.UnixMilli(ms).UTC().Format(time.DateOnly)})
			}
		case "emoji":
			label := attr(node, "text")
			if label == "" {
				label = attr(node, "shortName")
			}
			if label != "" {
				out = append(out, token{Type: "emoji", Text: label})
			}
		default:
			if text := strings.TrimSuffix(node.lines(0), "\n"); text != "" {
				out = append(out, node.marked(text))
			}
		}
	}
	return out
}

// marked wraps a text node with every supported Jira ADF inline mark safely.
func (a adf) marked(text string) token {
	var marks []struct {
		Type  string
		Attrs struct {
			Href  string
			Type  string
			Color string
		}
	}
	t := token{Type: "text", Text: text}
	if len(a.Marks) == 0 || json.Unmarshal(a.Marks, &marks) != nil {
		return t
	}
	seen := map[string]bool{}
	for _, mark := range marks {
		if mark.Type == "code" {
			t = token{Type: "codespan", Text: text}
		}
	}
	for _, mark := range marks {
		switch mark.Type {
		case "em", "strong", "underline":
			if !seen[mark.Type] {
				seen[mark.Type] = true
				t = token{Type: mark.Type, Tokens: []token{t}}
			}
		case "strike":
			if !seen["del"] {
				seen["del"] = true
				t = token{Type: "del", Tokens: []token{t}}
			}
		case "subsup":
			if sub := mark.Attrs.Type; (sub == "sub" || sub == "sup") && !seen[sub] {
				seen[sub] = true
				t = token{Type: sub, Tokens: []token{t}}
			}
		case "textColor":
			if tone := jiraColorTone(mark.Attrs.Color); tone != "" && !seen["color"] {
				seen["color"] = true
				t = token{Type: "color", Tone: tone, Tokens: []token{t}}
			}
		case "backgroundColor":
			if tone := jiraColorTone(mark.Attrs.Color); tone != "" && !seen["mark"] {
				seen["mark"] = true
				if tone == "muted" {
					tone = "neutral"
				}
				t = token{Type: "mark", Tone: tone, Tokens: []token{t}}
			}
		case "link":
			if u := safeWebURL(mark.Attrs.Href); u != "" && !seen["link"] {
				seen["link"] = true
				t = token{Type: "link", Href: u, Tokens: []token{t}}
			}
		}
	}
	return t
}

func strong(tokens []token) token { return token{Type: "strong", Tokens: tokens} }

func (a adf) number(key string) int {
	n, _ := a.Attrs[key].(float64)
	return int(min(max(n, 0), 1<<16))
}

// fit keeps an answer within its limit. A text that has no room left shows without its formatting.
func (i *Issue) fit() {
	texts := []*[]token{&i.Rich}
	for n := range i.Comments {
		texts = append(texts, &i.Comments[n].Rich)
	}
	formatted := make([][]token, len(texts))
	for n, text := range texts {
		formatted[n], *text = *text, nil
	}
	room := ipc.MaxReplyBytes - otherRoom - ipc.Size(i)
	for n, text := range formatted {
		if len(text) == 0 {
			continue
		}
		if size := ipc.Size(text) + len(`,"rich":`); size <= room {
			room -= size
			*texts[n] = text
		}
	}
}
