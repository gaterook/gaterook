package trackers

import (
	"crypto/rand"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var (
	mdHeadingRe = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*$`)
	mdRuleRe    = regexp.MustCompile(`^\s*(?:---+|___+|\*\*\*+)\s*$`)
	mdPanelRe   = regexp.MustCompile(`^>\s*\[!(INFO|NOTE|WARNING|SUCCESS|ERROR|TIP)\]\s*(.*)$`)
	mdTaskRe    = regexp.MustCompile(`^(-|\*)\s+\[([ xX])\]\s+(.*)$`)
	mdBulletRe  = regexp.MustCompile(`^([-*])\s+(.*)$`)
	mdOrderedRe = regexp.MustCompile(`^([1-9][0-9]{0,8})\.\s+(.*)$`)
	mdMediaLine = regexp.MustCompile(`^!\[([^\]]*)\]\(([^)\s]+)\)\s*$`)
	mdTableSep  = regexp.MustCompile(`^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$`)
	mdBareURLRe = regexp.MustCompile(`^https?://[^\s<>()\[\]"']+`)
)

type mediaResolver func(fileID string) (uuid string, ok bool)

// markdown serializes an ADF document to editable Markdown when it carries formatting
// beyond plain text. Returns "" when plain() already carries everything editable.
func (a adf) markdown(media *mediaMap) string {
	var parts []string
	for _, b := range a.Content {
		if s := b.mdBlock(media, ""); s != "" {
			parts = append(parts, s)
		}
	}
	out := strings.Join(parts, "\n\n")
	if out == "" || out == a.plain() {
		return ""
	}
	return out
}

func (a adf) mdBlock(media *mediaMap, indent string) string {
	attr := func(key string) string { v, _ := a.Attrs[key].(string); return v }
	switch a.Type {
	case "paragraph":
		s := a.mdInline(media)
		if s == "" {
			return ""
		}
		return indentLines(s, indent)
	case "heading":
		level := min(max(a.number("level"), 1), 6)
		s := a.mdInline(media)
		if s == "" {
			return ""
		}
		return indent + strings.Repeat("#", level) + " " + s
	case "codeBlock":
		lang := attr("language")
		code := strings.TrimSuffix(a.lines(0), "\n")
		fence := "```"
		if strings.Contains(code, "```") {
			fence = "````"
		}
		return indentLines(fence+lang+"\n"+code+"\n"+fence, indent)
	case "blockquote":
		var inner []string
		for _, child := range a.Content {
			if s := child.mdBlock(media, ""); s != "" {
				inner = append(inner, s)
			}
		}
		if len(inner) == 0 {
			return ""
		}
		return indentLines(prefixLines(strings.Join(inner, "\n\n"), "> "), indent)
	case "panel":
		kind := strings.ToUpper(attr("panelType"))
		switch kind {
		case "INFO", "NOTE", "WARNING", "SUCCESS", "ERROR", "TIP":
		default:
			kind = "INFO"
		}
		var inner []string
		for _, child := range a.Content {
			if s := child.mdBlock(media, ""); s != "" {
				inner = append(inner, s)
			}
		}
		body := "> [!" + kind + "]"
		if len(inner) > 0 {
			body += "\n" + prefixLines(strings.Join(inner, "\n\n"), "> ")
		}
		return indentLines(body, indent)
	case "rule":
		return indent + "---"
	case "bulletList", "orderedList", "taskList":
		return a.mdList(media, indent)
	case "table":
		if s, ok := a.mdTable(media); ok {
			return indentLines(s, indent)
		}
		return indentLines(strings.Join(a.rows(), "\n"), indent)
	case "mediaSingle", "mediaGroup":
		var lines []string
		for _, child := range a.Content {
			if child.Type == "media" {
				if s := child.mdMedia(media); s != "" {
					lines = append(lines, indent+s)
				}
			}
		}
		return strings.Join(lines, "\n")
	case "media":
		if s := a.mdMedia(media); s != "" {
			return indent + s
		}
		return ""
	case "blockCard", "embedCard":
		if u := safeWebURL(attr("url")); u != "" {
			return indent + u
		}
		return ""
	case "expand", "nestedExpand":
		var parts []string
		if title := strings.TrimSpace(attr("title")); title != "" {
			parts = append(parts, "### "+title)
		}
		for _, child := range a.Content {
			if s := child.mdBlock(media, ""); s != "" {
				parts = append(parts, s)
			}
		}
		return indentLines(strings.Join(parts, "\n\n"), indent)
	case "layoutSection", "layoutColumn":
		var parts []string
		for _, child := range a.Content {
			if s := child.mdBlock(media, ""); s != "" {
				parts = append(parts, s)
			}
		}
		return indentLines(strings.Join(parts, "\n\n"), indent)
	default:
		if rows := a.rows(); len(rows) > 0 {
			return indentLines(strings.Join(rows, "\n"), indent)
		}
		return ""
	}
}

func (a adf) mdList(media *mediaMap, indent string) string {
	var lines []string
	start := a.order()
	idx := 0
	for _, child := range a.Content {
		switch a.Type {
		case "taskList":
			if child.Type == "taskItem" {
				box := "- [ ] "
				if child.Attrs["state"] == "DONE" {
					box = "- [x] "
				}
				lines = append(lines, indent+box+child.mdInline(media))
			} else if s := child.mdBlock(media, indent+"  "); s != "" {
				lines = append(lines, s)
			}
		case "bulletList", "orderedList":
			marker := "- "
			if a.Type == "orderedList" {
				marker = strconv.Itoa(start+idx) + ". "
				idx++
			}
			pad := strings.Repeat(" ", len(marker))
			var itemLines []string
			for j, sub := range child.Content {
				if j == 0 && sub.Type == "paragraph" {
					itemLines = append(itemLines, indent+marker+sub.mdInline(media))
				} else if s := sub.mdBlock(media, indent+pad); s != "" {
					if j == 0 {
						itemLines = append(itemLines, indent+marker+strings.TrimPrefix(s, indent+pad))
					} else {
						itemLines = append(itemLines, s)
					}
				}
			}
			if len(itemLines) > 0 {
				lines = append(lines, strings.Join(itemLines, "\n"))
			}
		}
	}
	return strings.Join(lines, "\n")
}

func (a adf) mdTable(media *mediaMap) (string, bool) {
	if len(a.Content) == 0 {
		return "", false
	}
	var rows [][]string
	cols := 0
	for _, row := range a.Content {
		if row.Type != "tableRow" || len(row.Content) == 0 {
			return "", false
		}
		var cells []string
		for _, cell := range row.Content {
			if cell.number("colspan") > 1 || cell.number("rowspan") > 1 || len(cell.Content) > 1 {
				return "", false
			}
			text := ""
			if len(cell.Content) == 1 {
				if cell.Content[0].Type != "paragraph" {
					return "", false
				}
				text = strings.ReplaceAll(cell.Content[0].mdInline(media), "|", `\|`)
				text = strings.ReplaceAll(text, "\n", " ")
			}
			cells = append(cells, text)
		}
		if cols == 0 {
			cols = len(cells)
		} else if len(cells) != cols {
			return "", false
		}
		rows = append(rows, cells)
	}
	var out []string
	formatRow := func(r []string) string { return "| " + strings.Join(r, " | ") + " |" }
	out = append(out, formatRow(rows[0]))
	out = append(out, "| "+strings.Join(slices.Repeat([]string{"---"}, cols), " | ")+" |")
	for _, r := range rows[1:] {
		out = append(out, formatRow(r))
	}
	return strings.Join(out, "\n"), true
}

func (a adf) mdMedia(media *mediaMap) string {
	attr := func(key string) string { v, _ := a.Attrs[key].(string); return v }
	alt := strings.NewReplacer("[", `\[`, "]", `\]`, "\n", " ").Replace(strings.TrimSpace(attr("alt")))
	if attr("type") == "external" {
		if u := safeWebURL(attr("url")); u != "" {
			return "![" + alt + "](" + u + ")"
		}
		return ""
	}
	if f, ok := media.resolve(attr("id"), attr("alt")); ok {
		if alt == "" {
			alt = strings.NewReplacer("[", `\[`, "]", `\]`, "\n", " ").Replace(f.Name)
		}
		return "![" + alt + "](attachment:" + f.ID + ")"
	}
	return ""
}

func (a adf) mdInline(media *mediaMap) string {
	var b strings.Builder
	attr := func(n adf, key string) string { v, _ := n.Attrs[key].(string); return v }
	for _, node := range a.Content {
		switch node.Type {
		case "hardBreak":
			b.WriteByte('\n')
		case "inlineCard":
			if u := safeWebURL(attr(node, "url")); u != "" {
				b.WriteString(u)
			}
		case "mediaInline":
			if s := node.mdMedia(media); s != "" {
				b.WriteString(s)
			}
		case "text":
			b.WriteString(node.mdMarked(node.Text))
		default:
			b.WriteString(strings.TrimSuffix(node.lines(0), "\n"))
		}
	}
	return b.String()
}

func (a adf) mdMarked(text string) string {
	if len(a.Marks) == 0 || text == "" {
		return text
	}
	var marks []struct {
		Type  string
		Attrs struct{ Href string }
	}
	if json.Unmarshal(a.Marks, &marks) != nil {
		return text
	}
	out := text
	hasCode := false
	for _, m := range marks {
		if m.Type == "code" {
			hasCode = true
			out = wrapBackticks(out)
			break
		}
	}
	seen := map[string]bool{}
	for _, m := range marks {
		if seen[m.Type] {
			continue
		}
		seen[m.Type] = true
		switch m.Type {
		case "strong":
			out = "**" + out + "**"
		case "em":
			out = "*" + out + "*"
		case "strike":
			out = "~~" + out + "~~"
		case "link":
			if u := safeWebURL(m.Attrs.Href); u != "" {
				if !hasCode && out == u {
					out = u
				} else {
					out = "[" + strings.ReplaceAll(out, "]", `\]`) + "](" + u + ")"
				}
			}
		}
	}
	return out
}

func wrapBackticks(s string) string {
	ticks := "`"
	for strings.Contains(s, ticks) {
		ticks += "`"
	}
	if strings.HasPrefix(s, "`") || strings.HasSuffix(s, "`") {
		return ticks + " " + s + " " + ticks
	}
	return ticks + s + ticks
}

func indentLines(s, indent string) string {
	if indent == "" || s == "" {
		return s
	}
	return indent + strings.ReplaceAll(s, "\n", "\n"+indent)
}

func prefixLines(s, prefix string) string {
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if l == "" {
			lines[i] = strings.TrimRight(prefix, " ")
		} else {
			lines[i] = prefix + l
		}
	}
	return strings.Join(lines, "\n")
}

// hasRichMarkdown reports whether text contains formatting constructs that require the Markdown->ADF parser.
func hasRichMarkdown(text string) bool {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if mdHeadingRe.MatchString(line) || mdRuleRe.MatchString(line) || strings.HasPrefix(trimmed, "```") ||
			strings.HasPrefix(trimmed, ">") || mdMediaLine.MatchString(trimmed) || mdTaskRe.MatchString(trimmed) ||
			mdTableSep.MatchString(line) {
			return true
		}
	}
	return strings.Contains(text, "**") || strings.Contains(text, "~~") || strings.Contains(text, "`") ||
		strings.Contains(text, "](") || strings.Contains(text, "http://") || strings.Contains(text, "https://") ||
		hasInlineItalic(text)
}

func hasInlineItalic(text string) bool {
	for i := 0; i < len(text); i++ {
		if text[i] == '*' && (i == 0 || text[i-1] != '\\') && i+1 < len(text) && text[i+1] != '*' && text[i+1] != ' ' && text[i+1] != '\n' {
			if end := findClosing(text, i+1, "*"); end > i+1 && text[end-1] != ' ' {
				return true
			}
		}
	}
	return false
}

// markdownToADF converts Markdown text (headings, marks, links, code blocks, quotes, panels,
// tables, rules, lists, tasks, and media) into a valid Jira Atlassian Document Format tree.
func markdownToADF(text string, resolve mediaResolver) adf {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	content := parseMarkdownBlocks(lines, 0, resolve)
	return adf{Type: "doc", Version: 1, Content: content}
}

func parseMarkdownBlocks(lines []string, depth int, resolve mediaResolver) []adf {
	var out []adf
	for len(lines) > 0 {
		line := lines[0]
		trimmed := strings.TrimSpace(line)

		// Empty line between blocks
		if trimmed == "" {
			lines = lines[1:]
			continue
		}

		// Fenced code block
		if strings.HasPrefix(trimmed, "```") {
			fence := "```"
			for strings.HasPrefix(trimmed, fence+"`") {
				fence += "`"
			}
			lang := strings.TrimSpace(strings.TrimPrefix(trimmed, fence))
			lines = lines[1:]
			var code []string
			for len(lines) > 0 && strings.TrimSpace(lines[0]) != fence {
				code = append(code, lines[0])
				lines = lines[1:]
			}
			if len(lines) > 0 {
				lines = lines[1:]
			}
			block := adf{Type: "codeBlock"}
			if lang != "" {
				block.Attrs = map[string]any{"language": lang}
			}
			if body := strings.Join(code, "\n"); body != "" {
				block.Content = []adf{{Type: "text", Text: body}}
			}
			out = append(out, block)
			continue
		}

		// Horizontal rule
		if mdRuleRe.MatchString(line) {
			out = append(out, adf{Type: "rule"})
			lines = lines[1:]
			continue
		}

		// Heading
		if m := mdHeadingRe.FindStringSubmatch(line); m != nil {
			out = append(out, adf{
				Type:    "heading",
				Attrs:   map[string]any{"level": float64(len(m[1]))},
				Content: parseInlineMarks(m[2]),
			})
			lines = lines[1:]
			continue
		}

		// Panel (> [!INFO] ...) or Blockquote (> ...)
		if strings.HasPrefix(trimmed, ">") && depth < 6 {
			var qLines []string
			for len(lines) > 0 && strings.HasPrefix(strings.TrimSpace(lines[0]), ">") {
				qLines = append(qLines, strings.TrimSpace(lines[0]))
				lines = lines[1:]
			}
			if pm := mdPanelRe.FindStringSubmatch(qLines[0]); pm != nil {
				panelType := strings.ToLower(pm[1])
				if panelType == "tip" {
					panelType = "success"
				}
				var body []string
				if pm[2] != "" {
					body = append(body, pm[2])
				}
				for _, ql := range qLines[1:] {
					body = append(body, strings.TrimPrefix(strings.TrimPrefix(ql, ">"), " "))
				}
				inner := parseMarkdownBlocks(body, depth+1, resolve)
				if len(inner) == 0 {
					inner = []adf{{Type: "paragraph"}}
				}
				out = append(out, adf{
					Type:    "panel",
					Attrs:   map[string]any{"panelType": panelType},
					Content: inner,
				})
			} else {
				var body []string
				for _, ql := range qLines {
					body = append(body, strings.TrimPrefix(strings.TrimPrefix(ql, ">"), " "))
				}
				inner := parseMarkdownBlocks(body, depth+1, resolve)
				if len(inner) == 0 {
					inner = []adf{{Type: "paragraph"}}
				}
				out = append(out, adf{Type: "blockquote", Content: inner})
			}
			continue
		}

		// GFM Pipe Table
		if len(lines) >= 2 && strings.Contains(line, "|") && mdTableSep.MatchString(lines[1]) {
			headerCells := splitTableRow(line)
			if len(headerCells) > 0 {
				var tableRows []adf
				var headerRow []adf
				for _, hc := range headerCells {
					headerRow = append(headerRow, adf{Type: "tableHeader", Content: []adf{mdParagraph(hc)}})
				}
				tableRows = append(tableRows, adf{Type: "tableRow", Content: headerRow})
				lines = lines[2:]
				for len(lines) > 0 && strings.Contains(lines[0], "|") && strings.TrimSpace(lines[0]) != "" {
					rowCells := splitTableRow(lines[0])
					for len(rowCells) < len(headerCells) {
						rowCells = append(rowCells, "")
					}
					rowCells = rowCells[:len(headerCells)]
					var cells []adf
					for _, rc := range rowCells {
						cells = append(cells, adf{Type: "tableCell", Content: []adf{mdParagraph(rc)}})
					}
					tableRows = append(tableRows, adf{Type: "tableRow", Content: cells})
					lines = lines[1:]
				}
				out = append(out, adf{Type: "table", Content: tableRows})
				continue
			}
		}

		// Standalone media line ![alt](url or attachment:id)
		if m := mdMediaLine.FindStringSubmatch(trimmed); m != nil {
			if node, ok := makeMediaSingle(m[1], m[2], resolve); ok {
				out = append(out, node)
				lines = lines[1:]
				continue
			}
		}

		// Task list (- [ ] / - [x])
		if mdTaskRe.MatchString(line) && depth < 6 {
			var items []adf
			for len(lines) > 0 {
				tm := mdTaskRe.FindStringSubmatch(lines[0])
				if tm == nil {
					break
				}
				state := "TODO"
				if tm[2] == "x" || tm[2] == "X" {
					state = "DONE"
				}
				items = append(items, adf{
					Type:    "taskItem",
					Attrs:   map[string]any{"localId": rand.Text(), "state": state},
					Content: parseInlineMarks(tm[3]),
				})
				lines = lines[1:]
			}
			out = append(out, adf{
				Type:    "taskList",
				Attrs:   map[string]any{"localId": rand.Text()},
				Content: items,
			})
			continue
		}

		// Bullet list or Ordered list (supports nested lists via indentation)
		if depth < 8 && (mdBulletRe.MatchString(line) || mdOrderedRe.MatchString(line)) {
			var list adf
			var marker string
			nextOrder := 0
			isOrdered := false
			if om := mdOrderedRe.FindStringSubmatch(line); om != nil {
				isOrdered = true
				order, _ := strconv.Atoi(om[1])
				marker = om[1] + ". "
				list = adf{Type: "orderedList", Attrs: map[string]any{"order": float64(order)}}
				nextOrder = order
			} else {
				bm := mdBulletRe.FindStringSubmatch(line)
				marker = bm[1] + " "
				list = adf{Type: "bulletList"}
			}
			for len(lines) > 0 {
				cur := lines[0]
				var itemText, itemMarker string
				if isOrdered {
					om := mdOrderedRe.FindStringSubmatch(cur)
					if om == nil {
						break
					}
					order, _ := strconv.Atoi(om[1])
					if order != nextOrder {
						break
					}
					itemMarker = om[1] + ". "
					itemText = om[2]
					nextOrder = order + 1
				} else {
					if mdTaskRe.MatchString(cur) {
						break
					}
					bm := mdBulletRe.FindStringSubmatch(cur)
					if bm == nil {
						break
					}
					itemMarker = bm[1] + " "
					itemText = bm[2]
				}
				lines = lines[1:]
				indent := strings.Repeat(" ", len(itemMarker))
				var below []string
				for len(lines) > 0 && strings.HasPrefix(lines[0], indent) {
					below = append(below, lines[0][len(indent):])
					lines = lines[1:]
				}
				content := []adf{mdParagraph(itemText)}
				if len(below) > 0 {
					content = append(content, parseMarkdownBlocks(below, depth+1, resolve)...)
				}
				list.Content = append(list.Content, adf{Type: "listItem", Content: content})
			}
			_ = marker
			out = append(out, list)
			continue
		}

		// Regular paragraph (each non-empty line becomes a paragraph, keeping line semantics)
		out = append(out, mdParagraph(line))
		lines = lines[1:]
	}
	return out
}

func splitTableRow(line string) []string {
	s := strings.TrimSpace(line)
	s = strings.TrimPrefix(s, "|")
	s = strings.TrimSuffix(s, "|")
	var cells []string
	var cur strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) && s[i+1] == '|' {
			cur.WriteByte('|')
			i++
			continue
		}
		if s[i] == '|' {
			cells = append(cells, strings.TrimSpace(cur.String()))
			cur.Reset()
			continue
		}
		cur.WriteByte(s[i])
	}
	cells = append(cells, strings.TrimSpace(cur.String()))
	return cells
}

func makeMediaSingle(alt, target string, resolve mediaResolver) (adf, bool) {
	if id, ok := strings.CutPrefix(target, "attachment:"); ok && number.MatchString(id) {
		if resolve == nil {
			return adf{}, false
		}
		uuid, found := resolve(id)
		if !found || uuid == "" {
			return adf{}, false
		}
		attrs := map[string]any{"type": "file", "id": uuid, "collection": ""}
		if alt != "" {
			attrs["alt"] = alt
		}
		return adf{
			Type:    "mediaSingle",
			Attrs:   map[string]any{"layout": "center"},
			Content: []adf{{Type: "media", Attrs: attrs}},
		}, true
	}
	if u := safeWebURL(target); u != "" {
		attrs := map[string]any{"type": "external", "url": u}
		if alt != "" {
			attrs["alt"] = alt
		}
		return adf{
			Type:    "mediaSingle",
			Attrs:   map[string]any{"layout": "center"},
			Content: []adf{{Type: "media", Attrs: attrs}},
		}, true
	}
	return adf{}, false
}

func mdParagraph(line string) adf {
	p := adf{Type: "paragraph"}
	if line != "" {
		p.Content = parseInlineMarks(line)
	}
	return p
}

// parseInlineMarks parses inline Markdown syntax into ADF text nodes with marks.
func parseInlineMarks(s string) []adf {
	return parseInlineWith(s, nil, 0)
}

func parseInlineWith(s string, active []map[string]any, depth int) []adf {
	if s == "" {
		return nil
	}
	if depth > 8 {
		return []adf{markedText(s, active)}
	}
	var out []adf
	var plain strings.Builder
	flush := func() {
		if plain.Len() > 0 {
			out = append(out, markedText(plain.String(), active))
			plain.Reset()
		}
	}
	for i := 0; i < len(s); {
		// Backslash escape for Markdown punctuation
		if s[i] == '\\' && i+1 < len(s) && strings.ContainsRune(`\*_~`+"`"+`[]()`, rune(s[i+1])) {
			plain.WriteByte(s[i+1])
			i += 2
			continue
		}
		// Inline code span
		if s[i] == '`' {
			ticks := 1
			for i+ticks < len(s) && s[i+ticks] == '`' {
				ticks++
			}
			delim := s[i : i+ticks]
			if end := strings.Index(s[i+ticks:], delim); end > 0 {
				content := s[i+ticks : i+ticks+end]
				if len(content) >= 2 && content[0] == ' ' && content[len(content)-1] == ' ' && strings.TrimSpace(content) != "" {
					content = content[1 : len(content)-1]
				}
				flush()
				out = append(out, markedText(content, appendMark(active, map[string]any{"type": "code"})))
				i = i + ticks + end + ticks
				continue
			}
		}
		// Link: [label](url) or [label](<url>)
		if s[i] == '[' {
			if label, href, next, ok := parseMarkdownLink(s, i); ok {
				if u := safeWebURL(href); u != "" {
					flush()
					linkMark := map[string]any{"type": "link", "attrs": map[string]any{"href": u}}
					out = append(out, parseInlineWith(label, appendMark(active, linkMark), depth+1)...)
					i = next
					continue
				}
			}
		}
		// Bold: **text**
		if strings.HasPrefix(s[i:], "**") && i+2 < len(s) && s[i+2] != ' ' {
			if end := findClosing(s, i+2, "**"); end > i+2 && s[end-1] != ' ' {
				flush()
				out = append(out, parseInlineWith(s[i+2:end], appendMark(active, map[string]any{"type": "strong"}), depth+1)...)
				i = end + 2
				continue
			}
		}
		// Strikethrough: ~~text~~
		if strings.HasPrefix(s[i:], "~~") && i+2 < len(s) && s[i+2] != ' ' {
			if end := findClosing(s, i+2, "~~"); end > i+2 && s[end-1] != ' ' {
				flush()
				out = append(out, parseInlineWith(s[i+2:end], appendMark(active, map[string]any{"type": "strike"}), depth+1)...)
				i = end + 2
				continue
			}
		}
		// Italic: *text*
		if s[i] == '*' && i+1 < len(s) && s[i+1] != '*' && s[i+1] != ' ' {
			if end := findClosing(s, i+1, "*"); end > i+1 && s[end-1] != ' ' {
				flush()
				out = append(out, parseInlineWith(s[i+1:end], appendMark(active, map[string]any{"type": "em"}), depth+1)...)
				i = end + 1
				continue
			}
		}
		// Bare HTTP(S) URL
		if (strings.HasPrefix(s[i:], "https://") || strings.HasPrefix(s[i:], "http://")) &&
			(i == 0 || !isURLPrefixChar(s[i-1])) {
			if m := mdBareURLRe.FindString(s[i:]); m != "" {
				trimmed := strings.TrimRight(m, ".,;:!?")
				if u := safeWebURL(trimmed); u != "" {
					flush()
					linkMark := map[string]any{"type": "link", "attrs": map[string]any{"href": u}}
					out = append(out, markedText(trimmed, appendMark(active, linkMark)))
					i += len(trimmed)
					continue
				}
			}
		}
		plain.WriteByte(s[i])
		i++
	}
	flush()
	return out
}

func isURLPrefixChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '/'
}

func parseMarkdownLink(s string, start int) (label, href string, next int, ok bool) {
	// Find matching closing ']' allowing escaped brackets and one level of nested brackets.
	depth := 0
	closeBracket := -1
	for i := start; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
			continue
		}
		if s[i] == '[' {
			depth++
		} else if s[i] == ']' {
			depth--
			if depth == 0 {
				closeBracket = i
				break
			}
		}
	}
	if closeBracket < 0 || closeBracket+1 >= len(s) || s[closeBracket+1] != '(' {
		return "", "", 0, false
	}
	label = strings.ReplaceAll(s[start+1:closeBracket], `\]`, "]")
	if label == "" {
		return "", "", 0, false
	}
	urlStart := closeBracket + 2
	if urlStart >= len(s) {
		return "", "", 0, false
	}
	if s[urlStart] == '<' {
		closeAngle := strings.IndexByte(s[urlStart+1:], '>')
		if closeAngle < 0 {
			return "", "", 0, false
		}
		closeParen := urlStart + 1 + closeAngle + 1
		if closeParen >= len(s) || s[closeParen] != ')' {
			return "", "", 0, false
		}
		return label, s[urlStart+1 : urlStart+1+closeAngle], closeParen + 1, true
	}
	parens := 0
	for i := urlStart; i < len(s); i++ {
		if s[i] == ' ' || s[i] == '\n' || s[i] == '\t' {
			return "", "", 0, false
		}
		if s[i] == '(' {
			parens++
		} else if s[i] == ')' {
			if parens == 0 {
				return label, s[urlStart:i], i + 1, true
			}
			parens--
		}
	}
	return "", "", 0, false
}

func findClosing(s string, from int, delim string) int {
	for i := from; i <= len(s)-len(delim); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
			continue
		}
		if strings.HasPrefix(s[i:], delim) {
			// Single '*' must not match the start of '**'.
			if delim == "*" && i+1 < len(s) && s[i+1] == '*' {
				i++
				continue
			}
			return i
		}
	}
	return -1
}

func appendMark(marks []map[string]any, next map[string]any) []map[string]any {
	kind, _ := next["type"].(string)
	out := make([]map[string]any, 0, len(marks)+1)
	for _, m := range marks {
		if m["type"] != kind {
			out = append(out, m)
		}
	}
	return append(out, next)
}

func markedText(text string, marks []map[string]any) adf {
	node := adf{Type: "text", Text: text}
	if len(marks) > 0 {
		if raw, err := json.Marshal(marks); err == nil {
			node.Marks = raw
		}
	}
	return node
}

// reviseMarkdown updates an existing Jira ADF document from edited Markdown text while preserving
// untouched ADF blocks (including mentions, statuses, dates, emojis, and unshown media/macros).
func (a adf) reviseMarkdown(text string, media *mediaMap, resolve mediaResolver) adf {
	if len(a.Content) == 0 {
		if hasRichMarkdown(text) {
			return markdownToADF(text, resolve)
		}
		return document(text)
	}
	oldMD := a.markdown(media)
	if text == a.plain() || (oldMD != "" && text == oldMD) {
		return adf{Type: "doc", Version: 1, Content: a.Content}
	}
	// When the edit contains no Markdown formatting, delegate to the line-level ADF reviser so
	// plain-text edits preserve existing links, tables, and nested structures line by line.
	if !hasRichMarkdown(text) {
		return a.revise(text)
	}
	// Map each original block by both its editable Markdown and plain representations so unchanged
	// blocks keep their exact original ADF (mentions, emojis, statuses, custom attrs, etc.).
	type indexed struct {
		key   string
		plain string
		node  adf
		used  bool
	}
	oldBlocks := make([]indexed, len(a.Content))
	for i, b := range a.Content {
		plainKey := strings.Join(b.rows(), "\n")
		k := b.mdBlock(media, "")
		if k == "" {
			k = plainKey
		}
		oldBlocks[i] = indexed{key: k, plain: plainKey, node: b}
	}
	parsed := markdownToADF(text, resolve)
	out := make([]adf, 0, len(parsed.Content))
	for _, nb := range parsed.Content {
		plainKey := strings.Join(nb.rows(), "\n")
		key := nb.mdBlock(media, "")
		if key == "" {
			key = plainKey
		}
		matched := false
		if key != "" || plainKey != "" {
			for i := range oldBlocks {
				if !oldBlocks[i].used && ((key != "" && oldBlocks[i].key == key) || (plainKey != "" && oldBlocks[i].plain == plainKey)) {
					oldBlocks[i].used = true
					out = append(out, oldBlocks[i].node)
					matched = true
					break
				}
			}
		}
		if !matched {
			out = append(out, nb)
		}
	}
	// Preserve any original blocks that had no editable text representation (such as unresolved media or macros).
	for _, ob := range oldBlocks {
		if !ob.used && ob.key == "" && len(ob.node.hidden()) > 0 {
			out = append(out, ob.node)
		}
	}
	return adf{Type: "doc", Version: 1, Content: out}
}
