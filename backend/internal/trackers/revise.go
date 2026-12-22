package trackers

import (
	"crypto/rand"
	"maps"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// A developer edits the plain text of a document in Jira. This file writes that text back: a line that did not change
// keeps the formatting, mentions and files that plain text cannot carry, and one that did stays in its list, table or
// panel. Text does not show pictures and macros, so their removal is never meant.

// revision writes new lines over the rows of a document.
type revision struct {
	lines []string
	pair  []int // the line that takes the place of each row, or -1
	fresh bool  // most of the text is new
}

func (a adf) revise(text string) adf {
	r := revision{lines: strings.Split(text, "\n")}
	var rows []string
	for _, block := range a.Content {
		rows = append(rows, block.rows()...)
	}
	r.pair, r.fresh = pairs(rows, r.lines)
	return adf{Type: "doc", Version: 1, Content: r.inside(a.Content, 0, 0, len(r.lines), 0)}
}

func blank(line string) bool { return strings.TrimSpace(line) == "" }

func filled(lines []string) int {
	n := 0
	for _, line := range lines {
		if !blank(line) {
			n++
		}
	}
	return n
}

var marked = regexp.MustCompile(`^\s*(- (\[[ x]\] )?|[0-9]{1,9}\. )?`)

const same, alike = 1 << 30, 500

// likeness compares two lines without the markers of their lists. A higher number is a better match.
func likeness(a, b string) int {
	if a == b {
		return same - 1
	}
	shorter, common := min(len(a), len(b)), 0
	for common < shorter && a[common] == b[common] {
		common++
	}
	for tail := 1; common < shorter && a[len(a)-tail] == b[len(b)-tail]; tail++ {
		common++
	}
	return 1 + 1000*common/max(len(a), len(b))
}

// pairs finds the line that takes the place of each row. A text that is mostly new keeps only the lines that both
// have, because the others belong to nothing that was there.
func pairs(rows, lines []string) (pair []int, fresh bool) {
	pair = slices.Repeat([]int{-1}, len(rows))
	bare := func(list []string) []string {
		out := make([]string, len(list))
		for i, line := range list {
			out[i] = line[len(marked.FindString(line)):]
		}
		return out
	}
	olds, news := bare(rows), bare(lines)
	match(pair, rows, lines, olds, news, 0)
	kept := 0
	for i, j := range pair {
		if j >= 0 && likeness(olds[i], news[j]) > alike && !blank(rows[i]) {
			kept++
		}
	}
	fresh = kept*2 < min(filled(rows), filled(lines)) && (kept == 0 || len(rows) != len(lines))
	for i, j := range pair {
		if fresh && j >= 0 && (likeness(olds[i], news[j]) <= alike || blank(rows[i])) {
			pair[i] = -1
		}
	}
	return pair, fresh
}

// match pairs rows with the lines from the first one on: the same ones, and the most similar ones between those.
func match(pair []int, rows, lines, olds, news []string, first int) {
	for len(rows) > 0 && len(lines) > 0 && rows[0] == lines[0] {
		pair[0] = first
		pair, rows, lines, olds, news, first = pair[1:], rows[1:], lines[1:], olds[1:], news[1:], first+1
	}
	for len(rows) > 0 && len(lines) > 0 && rows[len(rows)-1] == lines[len(lines)-1] {
		pair[len(rows)-1] = first + len(lines) - 1
		rows, lines = rows[:len(rows)-1], lines[:len(lines)-1]
	}
	if len(rows)*len(lines) > 1<<20 {
		i, j := 0, 0
		for _, a := range anchors(rows, lines) {
			match(pair[i:a[0]], rows[i:a[0]], lines[j:a[1]], olds[i:a[0]], news[j:a[1]], first+j)
			pair[a[0]] = first + a[1]
			i, j = a[0]+1, a[1]+1
		}
		if i > 0 {
			match(pair[i:], rows[i:], lines[j:], olds[i:], news[j:], first+j)
		}
		return
	}
	score := func(i, j int) int {
		if rows[i] == lines[j] {
			return same
		}
		return likeness(olds[i], news[j])
	}
	// best[i][j] is what the rows from i on and the lines from j on can reach.
	best := make([][]int, len(rows)+1)
	for i := range best {
		best[i] = make([]int, len(lines)+1)
	}
	for i := len(rows) - 1; i >= 0; i-- {
		for j := len(lines) - 1; j >= 0; j-- {
			best[i][j] = max(best[i+1][j], best[i][j+1], score(i, j)+best[i+1][j+1])
		}
	}
	for i, j := 0, 0; i < len(rows) && j < len(lines); {
		switch best[i][j] {
		case score(i, j) + best[i+1][j+1]:
			pair[i] = first + j
			i++
			j++
		case best[i+1][j]:
			i++
		default:
			j++
		}
	}
}

// anchors splits a long text at the lines that both sides have once, as many as are in the same order.
func anchors(rows, lines []string) [][2]int {
	once := func(list []string) map[string]int {
		at := make(map[string]int, len(list))
		for i, line := range list {
			if _, again := at[line]; again {
				i = -1
			}
			at[line] = i
		}
		return at
	}
	olds, news := once(rows), once(lines)
	var ends []int // the row that ends the best chain of each length
	above := make([]int, len(rows))
	for i, row := range rows {
		j, both := news[row]
		if !both || j < 0 || olds[row] < 0 {
			continue
		}
		n := sort.Search(len(ends), func(n int) bool { return news[rows[ends[n]]] > j })
		if n > 0 {
			above[i] = ends[n-1]
		}
		if n == len(ends) {
			ends = append(ends, i)
		}
		ends[n] = i
	}
	if len(ends) == 0 {
		return nil
	}
	chain, row := make([][2]int, len(ends)), ends[len(ends)-1]
	for n := range slices.Backward(chain) {
		chain[n] = [2]int{row, news[rows[row]]}
		row = above[row]
	}
	return chain
}

// text returns new lines without the markers of the lists around them.
func (r revision) text(from, to, indent int) []string {
	out := make([]string, 0, to-from)
	for _, line := range r.lines[from:to] {
		out = append(out, line[min(indent, len(line)):])
	}
	return out
}

// part is a node with the rows that it shows in its parent and the new lines from the first to the last one of them.
type part struct {
	adf
	row, rows, from, to int
	gone                bool
}

// parts tells where the content of a node is now. It fails if the content does not consist of whole rows.
func (r revision) parts(a adf, row int) ([]part, bool) {
	var out []part
	end := row
	for _, child := range a.Content {
		p := part{adf: child, row: end, rows: len(child.rows()), gone: true}
		if a.Type == "bulletList" || a.Type == "orderedList" {
			p.rows = max(1, p.rows)
		}
		if end += p.rows; end > len(r.pair) {
			return nil, false
		}
		for _, line := range r.pair[p.row:end] {
			if line < 0 {
				continue
			}
			if p.gone {
				p.from = line
			}
			p.to, p.gone = line+1, false
		}
		out = append(out, p)
	}
	return out, a.Type == "" || end-row == len(a.rows())
}

// inside returns the blocks that show the lines between from and to. Row is the first one of the old blocks.
func (r revision) inside(old []adf, row, from, to, indent int) []adf {
	var out []adf
	joins := false // whether a list can go on in the next block
	write := func(until int) {
		if from < until {
			for _, b := range blocks(r.text(from, until, indent), 0) {
				out = extend(out, b)
			}
			from, joins = until, true
		}
	}
	list, _ := r.parts(adf{Content: old}, row)
	seen := from
	if !slices.ContainsFunc(list, func(p part) bool { return !p.gone }) {
		seen = to
	}
	for _, p := range list {
		var written []adf
		if !p.gone {
			seen, written = p.to, r.block(p, indent)
		}
		if written == nil {
			// The lines, if any, wait for the next block.
			hidden := p.hidden()
			if p.rows == 0 {
				hidden = []adf{p.adf}
			}
			if len(hidden) > 0 {
				write(seen)
				out, joins = append(out, hidden...), false
			}
			continue
		}
		write(p.from)
		if joins {
			out, written = extend(out, written[0]), written[1:]
		}
		out, from, joins = append(out, written...), p.to, false
	}
	write(to)
	return out
}

// hidden returns what a block that is gone has beside its text.
func (a adf) hidden() []adf {
	switch a.Type {
	case "mediaSingle":
		a.Content = slices.DeleteFunc(slices.Clone(a.Content), func(c adf) bool { return c.Type == "caption" })
		return []adf{a}
	case "mediaGroup", "extension":
		return []adf{a}
	case "paragraph", "heading", "taskItem", "decisionItem", "caption":
		if files := silent(a.Content); len(files) > 0 {
			return []adf{{Type: "paragraph", Content: files}}
		}
		return nil
	}
	var out []adf
	for _, child := range a.Content {
		out = append(out, child.hidden()...)
	}
	return out
}

// silent returns the files and other nodes of a line that show no text.
func silent(line []adf) (out []adf) {
	for _, node := range line {
		if node.Type != "text" && node.lines(0) == "" {
			out = append(out, node)
		}
	}
	return out
}

// block writes new lines into a block. It returns nothing if the block has no place in the new text: its own text is
// gone, or a line needs a block of another kind.
func (r revision) block(p part, indent int) []adf {
	rows, lines := p.adf.rows(), r.text(p.from, p.to, indent)
	if len(rows) == 0 {
		rows = []string{""} // an item without text
	}
	if slices.Equal(rows, lines) {
		return []adf{p.adf}
	}
	b := p.adf
	list, whole := r.parts(b, p.row)
	switch b.Type {
	case "paragraph", "heading":
		item := listed.MatchString(lines[0]) && !listed.MatchString(rows[0])
		if b.Type == "heading" { // it can have a number
			item = item && strings.HasPrefix(lines[0], "- ") || filled(lines) == 0
		}
		if item {
			return nil
		}
		b.Content = r.sentences(p, indent)
	case "caption", "decisionItem", "taskItem":
		b.Content = r.sentences(p, indent)
	case "codeBlock":
		if filled(lines) == 0 {
			return nil
		}
		b.Content = paragraph(strings.Join(lines, "\n")).Content
	case "bulletList", "orderedList", "taskList":
		if !whole {
			return nil
		}
		return r.list(b, list, p.from, p.to, indent)
	case "table", "tableRow", "layoutSection", "decisionList", "mediaSingle":
		if !whole || r.lost(p) {
			return nil
		}
		if b.Content = r.cells(list, p.from, p.to, indent); b.Content == nil {
			return nil
		}
	case "panel", "expand", "nestedExpand", "blockquote":
		if !whole || filled(lines) == 0 {
			return nil
		}
		b.Content = r.inside(b.Content, p.row, p.from, p.to, indent)
	default:
		if !whole || b.Text != "" || len(b.Content) == 0 {
			return nil
		}
		b.Content = r.inside(b.Content, p.row, p.from, p.to, indent)
	}
	return []adf{b}
}

// lost tells whether a table or a row of it has so little left that the lines are not its cells any more.
func (r revision) lost(p part) bool {
	rows, lines := p.adf.rows(), r.lines[p.from:p.to]
	if filled(rows) > 0 && filled(lines) == 0 && len(lines) < len(rows) {
		return true
	}
	left := 0
	for i, row := range rows {
		if !blank(row) && r.pair[p.row+i] >= 0 {
			left++
		}
	}
	return r.fresh && (p.Type == "tableRow" || p.Type == "layoutSection") && left*2 < filled(rows)
}

// sentences writes new lines into a block of text. A line break inside of it stays one.
func (r revision) sentences(p part, indent int) []adf {
	rows, old := p.adf.rows(), [][]adf{nil}
	for _, node := range p.Content {
		if node.Type == "hardBreak" {
			old = append(old, nil)
		} else {
			old[len(old)-1] = append(old[len(old)-1], node)
		}
	}
	if len(old) != len(rows) {
		old = append([][]adf{silent(p.Content)}, make([][]adf, len(rows))...)
	}
	var out []adf
	for i, line := range r.text(p.from, p.to, indent) {
		if i > 0 {
			out = append(out, adf{Type: "hardBreak"})
		}
		row := slices.Index(r.pair[p.row:p.row+len(rows)], p.from+i)
		if row < 0 {
			out = append(out, paragraph(line).Content...)
			continue
		}
		out = append(out, sentence(old[row], line)...)
		old[row] = nil
	}
	for _, line := range old {
		out = append(out, silent(line)...)
	}
	return out
}

// sentence writes a new line over the nodes of an old one. The nodes before and after the change stay.
func sentence(old []adf, line string) []adf {
	start, end := 0, len(old)
	for ; start < end; start++ {
		text := old[start].lines(0)
		if !strings.HasPrefix(line, text) {
			break
		}
		line = line[len(text):]
	}
	for ; start < end; end-- {
		text := old[end-1].lines(0)
		if !strings.HasSuffix(line, text) {
			break
		}
		line = line[:len(line)-len(text)]
	}
	return slices.Concat(old[:start], paragraph(line).Content, silent(old[start:end]), old[end:])
}

// cells writes new lines into the parts of a table or another frame. It can hold no text between them, so the part
// above takes it. An empty cell stays, because the others would move into its place.
func (r revision) cells(list []part, from, to, indent int) []adf {
	first, end := -1, to
	for i := len(list) - 1; i >= 0; i-- {
		p := &list[i]
		if p.gone = p.gone || p.Type == "tableRow" && r.lost(*p); !p.gone {
			first, end, p.to = i, p.from, end
		}
	}
	if first < 0 {
		return nil
	}
	list[first].from = from
	var out []adf
	for _, p := range list {
		switch {
		case p.rows == 0:
			out = append(out, p.adf)
		case p.gone:
			if left, ok := p.emptied(); ok {
				out = append(out, left)
			}
		default:
			written := r.block(p, indent)
			if written == nil {
				return nil
			}
			out = append(out, written...)
		}
	}
	return out
}

// emptied returns what stays of a part of a table without its text: a cell, or a row that has pictures.
func (a adf) emptied() (adf, bool) {
	switch a.Type {
	case "tableCell", "tableHeader", "layoutColumn":
		a.Content = append([]adf{paragraph("")}, a.hidden()...)
		return a, true
	case "tableRow":
		if len(a.hidden()) == 0 {
			return a, false
		}
		cells := slices.Clone(a.Content)
		for i := range cells {
			cells[i], _ = cells[i].emptied()
		}
		a.Content = cells
		return a, true
	}
	return a, false
}

var markers = map[string]*regexp.Regexp{
	"bulletList":  regexp.MustCompile(`^- `),
	"orderedList": regexp.MustCompile(`^([0-9]{1,9})\. `),
	"taskList":    regexp.MustCompile(`^- \[([ x])\] `),
}

// list writes new lines into a list. A line that is not an item ends it, and another list goes on below.
func (r revision) list(l adf, items []part, from, to, indent int) []adf {
	var out []adf
	write := func(until int) {
		for _, b := range blocks(r.text(from, until, indent), 0) {
			out = extend(out, b)
		}
		from = until
	}
	seen := from
	for i, p := range items {
		var written []adf
		end, nested := p.to, l.Type == "taskList" && p.Type == "taskList"
		if !p.gone {
			seen = p.to
			if nested {
				written = r.block(p, indent)
			} else {
				// New lines can go on below the last one of the item.
				p.to = to
				if next := slices.IndexFunc(items[i+1:], func(p part) bool { return !p.gone }); next >= 0 {
					p.to = items[i+1+next].from
				}
				written, end = r.entry(l, p, indent)
			}
		}
		if written == nil {
			if hidden := p.hidden(); len(hidden) > 0 {
				write(seen)
				out = append(out, hidden...)
			}
			continue
		}
		write(p.from)
		for _, b := range written {
			// A list of tasks in another one needs an item above it.
			if n := len(out); nested && b.Type == l.Type && n > 0 && out[n-1].Type == l.Type {
				out[n-1].Content = append(slices.Clip(out[n-1].Content), b)
			} else {
				out = extend(out, b)
			}
		}
		from, seen = end, max(seen, end)
	}
	write(to)
	return out
}

// entry writes new lines into an item and returns a list with it alone. The first line has the marker, and the others
// are below its text. The item ends at the returned line. It returns nothing if the marker is gone.
func (r revision) entry(l adf, p part, indent int) ([]adf, int) {
	lines := r.text(p.from, p.to, indent)
	marker := markers[l.Type].FindStringSubmatch(lines[0])
	if marker == nil || l.Type == "taskList" && p.Type != "taskItem" {
		return nil, p.to
	}
	width := len(marker[0])
	for i, line := range lines {
		if i > 0 && !strings.HasPrefix(line, strings.Repeat(" ", width)) {
			lines, p.to = lines[:i], p.from+i
			break
		}
		lines[i] = line[width:]
	}
	for i, line := range r.pair[p.row : p.row+p.rows] {
		if line >= p.to {
			r.pair[p.row+i] = -1
		}
	}
	one := adf{Type: l.Type, Attrs: maps.Clone(l.Attrs), Marks: l.Marks}
	switch l.Type {
	case "orderedList":
		if one.Attrs == nil {
			one.Attrs = map[string]any{}
		}
		number, _ := strconv.Atoi(marker[1])
		one.Attrs["order"] = float64(number)
	case "taskList":
		p.Attrs = maps.Clone(p.Attrs)
		if p.Attrs == nil {
			p.Attrs = map[string]any{"localId": rand.Text()}
		}
		p.Attrs["state"] = "TODO"
		if marker[1] == "x" {
			p.Attrs["state"] = "DONE"
		}
	}
	sublist := func(content []adf) bool { return len(content) > 0 && markers[content[0].Type] != nil }
	before := sublist(p.Content)
	if written := r.block(p, indent+width); written != nil {
		p.adf = written[0]
	} else {
		p.Content = append(blocks(lines, 0), p.hidden()...)
	}
	if !before && sublist(p.Content) {
		// Jira expects text before a list in an item.
		p.Content = slices.Concat([]adf{paragraph(lines[0])}, blocks(lines[1:], 0), p.hidden())
	}
	one.Content = []adf{p.adf}
	return []adf{one}, p.to
}

// extend adds a block to others. The items of a list that goes on belong to the one above.
func extend(out []adf, b adf) []adf {
	if len(out) == 0 {
		return append(out, b)
	}
	last := &out[len(out)-1]
	if last.Type != b.Type && (last.Type == "taskList" || b.Type == "taskList") {
		above, tasks := last.tasks()
		below, also := b.tasks()
		if tasks && also {
			*last, b = above, below
		}
	}
	switch {
	case last.Type != b.Type,
		b.Type != "bulletList" && b.Type != "taskList" && b.Type != "orderedList",
		b.Type == "orderedList" && last.order()+len(last.Content) != b.order():
		return append(out, b)
	}
	last.Content = append(slices.Clip(last.Content), b.Content...)
	return out
}

// tasks turns new items with a box into tasks. Only a list of tasks next to them shows that they are meant as such.
func (a adf) tasks() (adf, bool) {
	if a.Type != "bulletList" {
		return a, a.Type == "taskList"
	}
	list := adf{Type: "taskList", Attrs: map[string]any{"localId": rand.Text()}}
	for _, entry := range a.Content {
		text := entry.plain()
		box := markers["taskList"].FindStringSubmatch("- " + text)
		if box == nil || len(entry.Content) != 1 || len(entry.Content[0].Content) != 1 || entry.Content[0].Content[0].Marks != nil {
			return a, false
		}
		state := "TODO"
		if box[1] == "x" {
			state = "DONE"
		}
		list.Content = append(list.Content, adf{
			Type: "taskItem", Attrs: map[string]any{"localId": rand.Text(), "state": state}, Content: paragraph(text[4:]).Content,
		})
	}
	return list, true
}
