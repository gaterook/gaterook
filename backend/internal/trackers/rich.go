package trackers

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// token is a part of a text with its formatting. The page shows it with the templates that it has for
// Markdown, so the names are those of its Markdown parser.
type token struct {
	Type    string    `json:"type,omitempty"`
	Text    string    `json:"text,omitempty"`
	Href    string    `json:"href,omitempty"`
	Lang    string    `json:"lang,omitempty"`
	Depth   int       `json:"depth,omitempty"`
	Start   int       `json:"start,omitempty"`
	Ordered bool      `json:"ordered,omitempty"`
	Checked bool      `json:"checked,omitempty"`
	Tokens  []token   `json:"tokens,omitempty"`
	Items   []token   `json:"items,omitempty"`
	Header  []token   `json:"header,omitempty"`
	Rows    [][]token `json:"rows,omitempty"`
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
	blocks := a.blocks(0)
	if slices.ContainsFunc(blocks, func(b token) bool {
		return b.Type != "paragraph" || slices.ContainsFunc(b.Tokens, func(t token) bool { return t.Type != "text" && t.Type != "br" })
	}) {
		return blocks
	}
	return nil
}

func (a adf) blocks(depth int) []token {
	var out []token
	for _, block := range a.Content {
		out = append(out, block.block(depth)...)
	}
	return out
}

func (a adf) block(depth int) []token {
	attr := func(key string) string { v, _ := a.Attrs[key].(string); return v }
	if depth >= richDepth {
		return a.asLines()
	}
	switch a.Type {
	case "paragraph", "caption":
		if text := a.inline(); len(text) > 0 {
			return []token{{Type: "paragraph", Tokens: text}}
		}
		return nil
	case "heading":
		if text := a.inline(); len(text) > 0 {
			return []token{{Type: "heading", Depth: min(max(a.number("level"), 1), 6), Tokens: text}}
		}
		return nil
	case "bulletList", "orderedList", "decisionList", "taskList":
		return []token{a.list(depth)}
	case "codeBlock":
		return []token{{Type: "code", Lang: attr("language"), Text: strings.TrimSuffix(a.lines(0), "\n")}}
	case "blockquote", "panel":
		return []token{{Type: "blockquote", Tokens: a.blocks(depth + 1)}}
	case "expand", "nestedExpand":
		blocks := a.blocks(depth + 1)
		if title := attr("title"); title != "" {
			blocks = append([]token{{Type: "paragraph", Tokens: []token{strong([]token{{Type: "text", Text: title}})}}}, blocks...)
		}
		return blocks
	case "layoutSection", "layoutColumn", "mediaSingle", "mediaGroup":
		return a.blocks(depth + 1)
	case "media":
		return []token{{Type: "paragraph", Tokens: []token{{Type: "image", Text: attr("alt")}}}}
	case "rule":
		return []token{{Type: "hr"}}
	case "table":
		if table, ok := a.table(); ok {
			return []token{table}
		}
	}
	return a.asLines()
}

func (a adf) list(depth int) token {
	list := token{Type: "list", Ordered: a.Type == "orderedList"}
	if list.Ordered {
		list.Start = a.order()
	}
	for _, child := range a.Content {
		item := token{Type: "list_item"}
		switch child.Type {
		case "taskItem":
			item.Tokens = []token{{Type: "checkbox", Checked: child.Attrs["state"] == "DONE"}, {Type: "text", Tokens: child.inline()}}
		case "decisionItem":
			item.Tokens = []token{{Type: "text", Tokens: child.inline()}}
		case "listItem":
			item.Tokens = child.blocks(depth + 1)
			// The first line stays beside its marker, as in a list without space between its items.
			if len(item.Tokens) > 0 && item.Tokens[0].Type == "paragraph" {
				item.Tokens[0].Type = "text"
			}
		default: // A list in a list of tasks stands beside the items, not in one of them.
			below := child.block(depth + 1)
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

// table keeps every cell in its column. One with cells across several rows shows as lines instead.
func (a adf) table() (token, bool) {
	table := token{Type: "table"}
	total := 0
	for i, row := range a.Content {
		var cells []token
		titles := 0
		for _, cell := range row.Content {
			width := max(cell.number("colspan"), 1)
			if total += width; cell.number("rowspan") > 1 || len(cells)+width > richColumns || total > richCells {
				return token{}, false
			}
			text := cell.cell()
			if cell.Type == "tableHeader" {
				titles++
				if i > 0 && len(text) > 0 {
					text = []token{strong(text)}
				}
			}
			cells = append(cells, token{Tokens: text})
			cells = append(cells, make([]token, width-1)...)
		}
		if i == 0 && titles == len(row.Content) {
			table.Header = cells
		} else {
			table.Rows = append(table.Rows, cells)
		}
	}
	return table, true
}

// cell puts the blocks of a table cell below each other.
func (a adf) cell() []token {
	var out []token
	for _, block := range a.Content {
		text := block.block(0)
		if len(text) != 1 || text[0].Type != "paragraph" && text[0].Type != "heading" {
			text = block.asLines()
		}
		if len(text) == 0 {
			continue
		}
		if len(out) > 0 {
			out = append(out, token{Type: "br"})
		}
		out = append(out, text[0].Tokens...)
	}
	return out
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

func (a adf) inline() []token {
	var out []token
	for _, node := range a.Content {
		switch node.Type {
		case "hardBreak":
			out = append(out, token{Type: "br"})
		case "inlineCard":
			if url, _ := node.Attrs["url"].(string); url != "" {
				out = append(out, token{Type: "link", Href: url, Tokens: []token{{Type: "text", Text: url}}})
			}
		case "mediaInline":
			out = append(out, token{Type: "image"})
		default:
			if text := strings.TrimSuffix(node.lines(0), "\n"); text != "" {
				out = append(out, node.marked(text))
			}
		}
	}
	return out
}

// marked puts the marks of a text around it. The page has no form for a color or an underline.
func (a adf) marked(text string) token {
	var marks []struct {
		Type  string
		Attrs struct{ Href string }
	}
	t := token{Type: "text", Text: text}
	if len(a.Marks) == 0 || json.Unmarshal(a.Marks, &marks) != nil {
		return t
	}
	forms := map[string]string{"em": "em", "strong": "strong", "strike": "del", "link": "link"}
	seen := map[string]bool{}
	for _, mark := range marks {
		if mark.Type == "code" {
			t = token{Type: "codespan", Text: text}
		}
	}
	for _, mark := range marks {
		form := forms[mark.Type]
		if form == "" || seen[form] {
			continue
		}
		seen[form] = true
		t = token{Type: form, Href: mark.Attrs.Href, Tokens: []token{t}}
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
