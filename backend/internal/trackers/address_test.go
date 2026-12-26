package trackers

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestAddressInText(t *testing.T) {
	search := "https://dev.example.org/lab?query=%22(title:(%5C%22a%5C%22%20OR%20b)%20AND%20[c])%22&page=0"
	for text, want := range map[string][]string{
		"See https://example.org/a, (https://example.org/b) or https://example.org/c...": {"https://example.org/a", "https://example.org/b", "https://example.org/c"},
		"Search " + search + ".":                                                {search},
		"Watch https://example.org/dQw4w9WgXc_, then stop":                      {"https://example.org/dQw4w9WgXc_"},
		"(see https://example.org/Foo_(bar))":                                   {"https://example.org/Foo_(bar)"},
		"**https://example.org/a** and [b](" + search + ")":                     {"https://example.org/a", search},
		"«https://example.org/a», “https://example.org/b”…":                     {"https://example.org/a", "https://example.org/b"},
		"\"https://example.org/a\",'https://example.org/b'":                     {"https://example.org/a", "https://example.org/b"},
		"https://name:secret@example.org/a https:// `https://example.org/code`": nil,
	} {
		var found []string
		var written strings.Builder
		for _, node := range parseInlineMarks(text) {
			written.WriteString(node.Text)
			var marks []struct {
				Type  string
				Attrs struct{ Href string }
			}
			if len(node.Marks) > 0 && json.Unmarshal(node.Marks, &marks) != nil {
				t.Fatalf("%s: %s", text, node.Marks)
			}
			for _, mark := range marks {
				if mark.Type == "link" {
					found = append(found, mark.Attrs.Href)
				}
			}
		}
		if !slices.Equal(found, want) {
			t.Errorf("%s\n got %q\nwant %q", text, found, want)
		}
		if plain := strings.NewReplacer("**", "", "`", "", "[b]("+search+")", "b").Replace(text); written.String() != plain {
			t.Errorf("%s was written as %s", text, written.String())
		}
	}
}

func TestLongAddress(t *testing.T) {
	long := "https://example.org/?q=" + strings.Repeat("a", 8000)
	if safeWebURL(long) != long || webAddress(long+").") != long {
		t.Error("an address of 8,000 signs is no link")
	}
	if safeWebURL(long+strings.Repeat("a", longestAddress)) != "" {
		t.Error("an address has no limit")
	}
	card := adf{Type: "paragraph", Content: []adf{{Type: "inlineCard", Attrs: map[string]any{"url": long}}}}
	if got := card.inline(nil); len(got) != 1 || got[0].Type != "inline_card" || got[0].Href != long {
		t.Errorf("a card with a long address is shown as %s", got[0].Type)
	}
	// A line of brackets takes no longer than any other one.
	if got := webAddress("https://example.org/" + strings.Repeat(")", 1<<20)); got != "https://example.org/" {
		t.Errorf("got %d signs", len(got))
	}
}
