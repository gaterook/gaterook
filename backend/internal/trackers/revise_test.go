package trackers

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func node(kind string, content ...adf) adf { return adf{Type: kind, Content: content} }

func words(text string) adf { return adf{Type: "text", Text: text} }

func link(text string) adf {
	return adf{Type: "text", Text: text, Marks: json.RawMessage(`[{"type":"link","attrs":{"href":"https://example.org"}}]`)}
}

func says(content ...adf) adf { return node("paragraph", content...) }

func task(state string, content ...adf) adf {
	return adf{Type: "taskItem", Attrs: map[string]any{"localId": "t", "state": state}, Content: content}
}

func picture(id string, below ...adf) adf {
	return node("mediaSingle", append([]adf{{Type: "media", Attrs: map[string]any{"id": id}}}, below...)...)
}

// outline shows a document in one line. A link has brackets.
func outline(nodes ...adf) string {
	short := map[string]string{"paragraph": "p", "heading": "h", "bulletList": "ul", "orderedList": "ol", "listItem": "li", "taskItem": "task",
		"taskList": "tasks", "tableRow": "row", "tableHeader": "head", "tableCell": "cell", "mediaSingle": "image", "hardBreak": "br"}
	var list []string
	for _, n := range nodes {
		text := short[n.Type]
		switch {
		case n.Type == "text" && n.Marks != nil:
			text = "[" + n.Text + "]"
		case n.Type == "text":
			text = n.Text
		case text == "":
			text = n.Type
		}
		for _, key := range []string{"order", "state", "id"} {
			if value, ok := n.Attrs[key]; ok {
				text += fmt.Sprintf(" %v", value)
			}
		}
		if len(n.Content) > 0 {
			text += "(" + outline(n.Content...) + ")"
		}
		list = append(list, text)
	}
	return strings.Join(list, ", ")
}

func TestEditStaysInItsBlock(t *testing.T) {
	cell := func(content ...adf) adf { return node("tableCell", says(content...)) }
	table := node("table",
		node("tableRow", node("tableHeader", says(words("Case"))), node("tableHeader", says(words("State")))),
		node("tableRow", cell(link("Refund")), cell(words("done"))),
		node("tableRow", cell(link("Payout")), cell()),
		node("tableRow", cell(link("Import")), node("tableCell", says(words("open")), picture("cell"))))
	list := node("bulletList",
		node("listItem", says(words("Read the "), link("report"), words(" first")), node("orderedList", node("listItem", says(link("the log"))))),
		node("listItem", says(link("Fix it")), picture("item")),
		node("listItem", says(link("Test it"))))
	tasks := node("taskList", task("TODO", link("Ask")), node("taskList", task("DONE", link("Sam"))), task("TODO", link("Build")))
	numbers := node("orderedList", node("listItem", says(link("one"))), node("listItem", says(link("two"))))
	const (
		cells = "Case\nState\nRefund\ndone\nPayout\n\nImport\nopen"
		items = "- Read the report first\n  1. the log\n- Fix it\n- Test it"
		head  = "row(head(p(Case)), head(p(State)))"
		first = "row(cell(p([Refund])), cell(p(done)))"
		last  = "row(cell(p([Import])), cell(p(open), image(media cell)))"
		read  = "li(p(Read the , [report],  first), ol(li(p([the log]))))"
		fix   = "li(p([Fix it]), image(media item))"
		check = "li(p([Test it]))"
	)
	for name, tc := range map[string]struct {
		doc        []adf
		text, want string
	}{
		"a cell": {[]adf{table}, strings.Replace(cells, "done", "in progress", 1),
			"table(" + head + ", row(cell(p([Refund])), cell(p(in progress))), row(cell(p([Payout])), cell(p)), " + last + ")"},
		"a new line in a cell": {[]adf{table}, strings.Replace(cells, "done", "started\nsince Monday", 1),
			"table(" + head + ", row(cell(p([Refund])), cell(p(started), p(since Monday))), row(cell(p([Payout])), cell(p)), " + last + ")"},
		"a list in a cell": {[]adf{table}, strings.Replace(cells, "done", "- a\n- b", 1),
			"table(" + head + ", row(cell(p([Refund])), cell(ul(li(p(a)), li(p(b))))), row(cell(p([Payout])), cell(p)), " + last + ")"},
		"a cell without its line": {[]adf{table}, strings.Replace(cells, "done\n", "", 1),
			"table(" + head + ", row(cell(p([Refund])), cell(p)), row(cell(p([Payout])), cell(p)), " + last + ")"},
		"a row without its lines": {[]adf{table}, strings.Replace(cells, "Payout\n\n", "", 1), "table(" + head + ", " + first + ", " + last + ")"},
		"a row that left a blank line": {[]adf{table}, strings.Replace(cells, "Refund\ndone\n", "\n", 1),
			"table(row(head(p(Case)), head(p(State), p)), row(cell(p([Payout])), cell(p)), " + last + ")"},
		"a picture in a row without its lines": {[]adf{table}, strings.Replace(cells, "\nImport\nopen", "", 1),
			"table(" + head + ", " + first + ", row(cell(p([Payout])), cell(p)), row(cell(p), cell(p, image(media cell))))"},
		"a table without its lines":              {[]adf{says(link("a")), table, says(link("b"))}, "a\n\nb", "p([a]), p, image(media cell), p([b])"},
		"a table in a text without it":           {[]adf{table}, "Goal\nState the reason\n- Case one\n- Case two\n\nNotes", "p(Goal), p(State the reason), ul(li(p(Case one)), li(p(Case two))), p, p(Notes), image(media cell)"},
		"an item":                                {[]adf{list}, strings.Replace(items, "Fix it", "Fix them", 1), "ul(" + read + ", li(p(Fix them), image(media item)), " + check + ")"},
		"a word beside a link":                   {[]adf{list}, strings.Replace(items, "first", "twice", 1), "ul(li(p(Read the , [report],  twice), ol(li(p([the log])))), " + fix + ", " + check + ")"},
		"a word before a link":                   {[]adf{list}, strings.Replace(items, "Read", "See", 1), "ul(li(p(See the , [report],  first), ol(li(p([the log])))), " + fix + ", " + check + ")"},
		"an item between others":                 {[]adf{list}, strings.Replace(items, "- Fix", "- New\n- Fix", 1), "ul(" + read + ", li(p(New)), " + fix + ", " + check + ")"},
		"an item below another":                  {[]adf{list}, strings.Replace(items, "log\n", "log\n  2. more\n", 1), "ul(li(p(Read the , [report],  first), ol(li(p([the log])), li(p(more)))), " + fix + ", " + check + ")"},
		"an item without its line":               {[]adf{list}, strings.Replace(items, "\n- Test it", "", 1), "ul(" + read + ", " + fix + ")"},
		"a picture without its item":             {[]adf{list}, strings.Replace(items, "- Fix it\n", "", 1), "ul(" + read + "), image(media item), ul(" + check + ")"},
		"text between items":                     {[]adf{list}, strings.Replace(items, "- Fix", "Then:\n- Fix", 1), "ul(" + read + "), p(Then:), ul(" + fix + ", " + check + ")"},
		"an item that became text":               {[]adf{list}, strings.Replace(items, "- Test", "Test", 1), "ul(" + read + ", " + fix + "), p(Test it)"},
		"text above a list":                      {[]adf{says(words("Steps")), list}, "- Steps\n" + items, "ul(li(p(Steps)), " + read + ", " + fix + ", " + check + ")"},
		"a finished task":                        {[]adf{tasks}, "- [x] Ask\n- [x] Sam\n- [ ] Build", "tasks(task DONE([Ask]), tasks(task DONE([Sam])), task TODO([Build]))"},
		"a new task":                             {[]adf{tasks}, "- [ ] Ask\n- [x] Sam\n- [ ] New\n- [ ] Build\n- [ ] Ship", "tasks(task TODO([Ask]), tasks(task DONE([Sam])), task TODO(New), task TODO([Build]), task TODO(Ship))"},
		"a list of tasks without the item above": {[]adf{tasks}, "- [x] Sam\n- [ ] Build", "tasks(task DONE([Sam]), task TODO([Build]))"},
		"a task that became text":                {[]adf{tasks}, "- [ ] Ask\nSam\n- [ ] Build", "tasks(task TODO([Ask])), p(Sam), tasks(task TODO([Build]))"},
		"another number":                         {[]adf{numbers}, "1. one\n2. new\n3. two", "ol 1(li(p([one])), li(p(new)), li(p([two])))"},
		"a number that stayed":                   {[]adf{numbers}, "1. one\n2. new\n2. two", "ol 1(li(p([one])), li(p(new))), ol 2(li(p([two])))"},
		"a heading":                              {[]adf{node("heading", words("Criteria")), list}, strings.Replace("Criteria\n"+items, "Criteria", "1. Acceptance", 1), "h(1. Acceptance), ul(" + read + ", " + fix + ", " + check + ")"},
		"a panel":                                {[]adf{node("panel", says(link("Note")), says(words("Old"))), says(link("b"))}, "Note\nNew\nmore\nb", "panel(p([Note]), p(New)), p(more), p([b])"},
		"a panel without text":                   {[]adf{node("panel", says(link("Note"))), says(link("b"))}, "\nb", "p, p([b])"},
		"code":                                   {[]adf{node("codeBlock", words("- a\n- b")), says(link("b"))}, "- a\n- c\nb", "codeBlock(- a\n- c), p([b])"},
		"a line in a paragraph":                  {[]adf{says(link("a"), node("hardBreak"), words("b"), node("hardBreak"), link("c"))}, "a\nB\nc", "p([a], br, B, br, [c])"},
		"a file in a line":                       {[]adf{says(words("See "), adf{Type: "mediaInline", Attrs: map[string]any{"id": "file"}}), says(link("b"))}, "b", "p(mediaInline file), p([b])"},
		"a caption without its line":             {[]adf{says(link("a")), picture("one", node("caption", words("Screen")))}, "a", "p([a]), image(media one)"},
		"another caption":                        {[]adf{says(link("a")), picture("one", node("caption", words("Screen")))}, "a\nThe page", "p([a]), image(media one, caption(The page))"},
		"a description of a picture":             {[]adf{picture("one")}, "Steps", "p(Steps), image(media one)"},
		"text below a picture":                   {[]adf{says(link("a")), picture("one")}, "a\nb", "p([a]), image(media one), p(b)"},
		"another text":                           {[]adf{node("heading", words("Goal")), says(link("Refund once"))}, "Move the import\nto the queue\ntonight", "p(Move the import), p(to the queue), p(tonight)"},
	} {
		doc := adf{Type: "doc", Content: tc.doc}
		before := outline(doc)
		if got := outline(doc.revise(tc.text).Content...); got != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", name, got, tc.want)
		}
		if outline(doc) != before {
			t.Errorf("%s: the old document changed", name)
		}
	}
}

// sampler makes documents that Jira accepts.
type sampler struct{ files int }

func (s *sampler) id() string { s.files++; return fmt.Sprint(s.files) }

func (s *sampler) sentence() []adf {
	texts := []string{"", "the same words", "the same words", "other words here", "- not an item", "7. not a number"}
	line := []adf{}
	for range rand.IntN(3) {
		if text := texts[rand.IntN(len(texts))]; text != "" {
			line = append(line, []adf{words(text), link(text), {Type: "mention", Attrs: map[string]any{"text": "@Sam"}}}[rand.IntN(3)])
		}
	}
	return line
}

func (s *sampler) blocks(depth int, kinds ...string) []adf {
	var out []adf
	for range 1 + rand.IntN(3) {
		kind := kinds[rand.IntN(len(kinds))]
		if depth > 3 {
			kind = "paragraph"
		}
		out = append(out, s.block(depth, kind))
	}
	return out
}

func (s *sampler) block(depth int, kind string) adf {
	b := node(kind)
	some := func(kind string, make func() []adf) {
		for range 1 + rand.IntN(3) {
			b.Content = append(b.Content, node(kind, make()...))
		}
	}
	switch kind {
	case "paragraph", "heading":
		b.Content = s.sentence()
		if rand.IntN(4) == 0 {
			b.Content = slices.Concat(b.Content, []adf{node("hardBreak")}, s.sentence())
		}
	case "codeBlock":
		b.Content = []adf{words([]string{"a", "a\n\nb", "- a\n  b"}[rand.IntN(3)])}
	case "mediaSingle":
		b = picture(s.id())
		if rand.IntN(3) == 0 {
			b = picture(s.id(), node("caption", s.sentence()...))
		}
	case "bulletList", "orderedList":
		some("listItem", func() []adf {
			return append([]adf{s.block(depth+1, "paragraph")}, s.blocks(depth+1, "paragraph", "bulletList", "orderedList", "mediaSingle", "codeBlock")[1:]...)
		})
	case "taskList":
		b.Content = []adf{task("TODO", s.sentence()...)}
		for range rand.IntN(3) {
			if depth < 3 && rand.IntN(3) == 0 {
				b.Content = append(b.Content, s.block(depth+1, "taskList"))
			} else {
				b.Content = append(b.Content, task("DONE", s.sentence()...))
			}
		}
	case "decisionList":
		some("decisionItem", s.sentence)
	case "table":
		columns := 1 + rand.IntN(3)
		some("tableRow", func() (row []adf) {
			for range columns {
				row = append(row, node("tableCell", s.blocks(depth+1, "paragraph", "paragraph", "bulletList", "taskList", "mediaSingle", "codeBlock")...))
			}
			return row
		})
	case "panel":
		b.Content = s.blocks(depth+1, "paragraph", "heading", "bulletList", "orderedList", "taskList")
	}
	return b
}

// wrong names the first part of a document that Jira would refuse.
func wrong(a adf) string {
	blocks := []string{"paragraph", "heading", "bulletList", "orderedList", "taskList", "decisionList", "table", "panel", "codeBlock", "mediaSingle"}
	inline := []string{"text", "hardBreak", "mention", "mediaInline"}
	allowed := map[string][]string{
		"doc": blocks, "panel": blocks, "tableCell": blocks, "paragraph": inline, "heading": inline, "taskItem": inline, "decisionItem": inline, "caption": inline,
		"bulletList": {"listItem"}, "orderedList": {"listItem"}, "listItem": {"paragraph", "bulletList", "orderedList", "mediaSingle", "codeBlock", "taskList"},
		"taskList": {"taskItem", "taskList"}, "decisionList": {"decisionItem"}, "table": {"tableRow"}, "tableRow": {"tableCell"}, "codeBlock": {"text"}, "mediaSingle": {"media", "caption"},
	}[a.Type]
	for i, child := range a.Content {
		first := i > 0 || a.Type == "listItem" && slices.Contains([]string{"paragraph", "mediaSingle", "codeBlock"}, child.Type) ||
			a.Type == "taskList" && child.Type == "taskItem" || a.Type != "listItem" && a.Type != "taskList"
		if !first || !slices.Contains(allowed, child.Type) {
			return a.Type + " has " + child.Type
		}
		if text := wrong(child); text != "" {
			return text
		}
	}
	if len(a.Content) == 0 && !slices.Contains([]string{"paragraph", "heading", "taskItem", "decisionItem", "caption", "codeBlock"}, a.Type) && !slices.Contains(inline, a.Type) && a.Type != "media" {
		return "empty " + a.Type
	}
	if a.Type == "text" && a.Text == "" {
		return "empty text"
	}
	return ""
}

func TestAnyEditLeavesAWholeDocument(t *testing.T) {
	count := func(a adf, kind string) int {
		n := 0
		var visit func(adf)
		visit = func(a adf) {
			if a.Type == kind {
				n++
			}
			for _, child := range a.Content {
				visit(child)
			}
		}
		visit(a)
		return n
	}
	filledLines := func(text string) []string {
		return slices.DeleteFunc(strings.Split(text, "\n"), blank)
	}
	var shape func(adf) string
	shape = func(a adf) string {
		if a.Type == "text" || a.Type == "mention" {
			return ""
		}
		text := a.Type + "("
		for _, child := range a.Content {
			text += shape(child)
		}
		return text + ")"
	}
	parts := []string{"- a", "1. b", "", "  c", "d", "the same words", "- [ ] e", "  - f", "- - g"}
	for range 4000 {
		s := &sampler{}
		doc := adf{Type: "doc", Content: s.blocks(0, "paragraph", "heading", "bulletList", "orderedList", "taskList", "decisionList", "table", "panel", "codeBlock", "mediaSingle")}
		if text := wrong(doc); text != "" {
			t.Fatal("the sample is wrong", text)
		}
		text := doc.plain()
		if got := doc.revise(text); !reflect.DeepEqual(got.Content, doc.Content) && text != "" {
			t.Fatalf("no change became one:\n%s\n%s", outline(doc.Content...), outline(got.Content...))
		}
		lines := strings.Split(text, "\n")
		// A longer line keeps the structure.
		at := rand.IntN(len(lines))
		longer := slices.Clone(lines)
		longer[at] += "!"
		got := doc.revise(strings.Join(longer, "\n"))
		if len(lines) > 4 && filled(lines) > 2 && !blank(lines[at]) && (shape(got) != shape(doc) || got.plain() != strings.Join(longer, "\n")) {
			t.Fatalf("line %d of %q:\n%s\n%s", at, lines, outline(doc.Content...), outline(got.Content...))
		}
		for range 1 + rand.IntN(4) {
			at := rand.IntN(len(lines) + 1)
			switch line := parts[rand.IntN(len(parts))]; {
			case rand.IntN(3) == 0 || at == len(lines):
				lines = slices.Insert(lines, at, line)
			case rand.IntN(2) == 0 && len(lines) > 1:
				lines = slices.Delete(lines, at, min(len(lines)-1, at+1+rand.IntN(3)))
			default:
				lines[at] = line
			}
		}
		text = strings.Join(lines, "\n")
		got = doc.revise(text)
		fail := func(why string) {
			t.Fatalf("%s: %q over\n%s\nbecame\n%s", why, lines, outline(doc.Content...), outline(got.Content...))
		}
		if text := wrong(got); text != "" {
			fail(text)
		}
		if !slices.Equal(filledLines(got.plain()), filledLines(text)) {
			fail("lost text")
		}
		if count(doc, "table") == 0 && got.plain() != text {
			fail("other text")
		}
		if count(got, "media") != count(doc, "media") {
			fail("lost pictures")
		}
	}
}

func TestLongEditKeepsUnchangedLines(t *testing.T) {
	doc := adf{Type: "doc"}
	var lines []string
	for i := range 6000 {
		text := fmt.Sprintf("Line %d", i)
		doc.Content = append(doc.Content, says(link(text)))
		lines = append(lines, text)
	}
	lines = slices.Insert(lines, 0, "New")
	lines[3000], lines[6000] = "Changed", "Last"
	got := doc.revise(strings.Join(lines, "\n"))
	links := 0
	for _, block := range got.Content {
		if block.Content[0].Marks != nil {
			links++
		}
	}
	if got.plain() != strings.Join(lines, "\n") || links != 5998 {
		t.Fatal("a long text lost its links", links)
	}
	// Nothing in common has to be fast too.
	for i := range lines {
		lines[i] = strings.Repeat("a", i%7)
	}
	if text := strings.Join(lines, "\n"); doc.revise(text).plain() != text {
		t.Fatal("a long text was changed")
	}
}
