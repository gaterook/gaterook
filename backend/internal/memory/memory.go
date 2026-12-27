// Package memory keeps what agents and the developer write down for later, and finds it
// again. A book belongs to one task or to one project. The caller decides who may open it.
package memory

import (
	"cmp"
	"crypto/rand"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Entry is one fact.
type Entry struct {
	ID string `json:"id"`
	// The title says the fact itself, so that a list of titles is worth reading.
	Title string `json:"title"`
	Text  string `json:"text,omitempty"`
	// Words has what else somebody might search for.
	Words []string `json:"words,omitempty"`
	// By is the ID of an AI app, or Developer.
	By string `json:"by"`
	// Run is where the entry comes from, and Source its name for the person, such as PAY-318.
	Run     string    `json:"run,omitempty"`
	Source  string    `json:"source,omitempty"`
	Updated time.Time `json:"updated"`
	// Revision goes up with each change, so that nobody overwrites what they have not seen.
	Revision int64 `json:"revision"`
}

// Developer is the author of what the person has written or edited. No agent changes that.
const Developer = "developer"

// Book holds the entries, the newest first.
type Book struct {
	Entries []Entry
	// Closed lets agents only read.
	Closed bool `json:",omitempty"`
}

const (
	MaxTitle = 120
	MaxText  = 4000
	maxWords = 12
	maxWord  = 40
)

var (
	Untitled  = errors.New("Give the entry a title that says the fact itself, in one line of up to 120 characters. Nothing was saved.")
	TooLong   = errors.New("The text has more than 4,000 characters. Shorten it, or save separate facts as entries of their own. Nothing was saved.")
	Sensitive = errors.New("This looks like a password, a key or a token. Write where it is kept instead. Nothing was saved.")
	Gone      = errors.New("The memory has no such entry. Search it again.")
	Changed   = errors.New("The entry has changed in the meantime. Read it again.")
	Theirs    = errors.New("The developer has written this entry, so only they change it. Tell them in the conversation what is different now. Nothing was changed.")
)

// Same says that the memory has the fact already.
type Same struct{ Entry Entry }

func (Same) Error() string { return "The memory has this fact already." }

// A text that looks like one of these is refused, because every agent reads the memory and
// its provider gets it. The patterns have to stay narrow: a refusal costs a fact.
var sensitive = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----` +
	// What services give their keys away by.
	`|\b(?:gh[opsur]_|github_pat_|glpat-|xox[abeoprs]-|sk-|sk_live_|rk_live_|AKIA|ASIA|AIza|ATATT|npm_|dop_v1_|hf_)[\w-]{12,}` +
	`|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}` +
	// A value with letters and digits right after its name. A sentence about where a password is kept has none there.
	`|(?i:(?:^|[^\p{L}\p{N}])(?:password|passwd|pwd|passphrase|secret|api[_ -]?key|access[_ -]?key|token|пароль|токен|ключ доступа))` +
	`\s*(?:[:=]|is\s|это\s|—)\s*\S?(?:[^\s\d]*\d+[^\s\d]*[A-Za-z]|[^\s\d]*[A-Za-z][^\s\d]*\d)\S*` +
	// An address with a password in it.
	`|\b[a-z][a-z\d+.-]*://[^\s/:@]+:[^\s/@]+@`)

// HasSecret checks text before it goes into persistent agent context.
func HasSecret(text string) bool { return sensitive.MatchString(text) }

// tidy keeps the lines of a text and leaves out what could disguise it.
func tidy(text string) string {
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return -1
		}
		return r
	}, text))
}

func line(text string) string { return strings.Join(strings.Fields(tidy(text)), " ") }

// Clean checks what somebody wants to save and brings it into shape.
func Clean(title, text string, words []string) (Entry, error) {
	e := Entry{Title: line(title), Text: tidy(text)}
	if e.Title == "" || utf8.RuneCountInString(e.Title) > MaxTitle {
		return Entry{}, Untitled
	}
	if utf8.RuneCountInString(e.Text) > MaxText {
		return Entry{}, TooLong
	}
	for _, word := range words {
		word = line(word)
		if word == "" || utf8.RuneCountInString(word) > maxWord || len(e.Words) == maxWords ||
			slices.ContainsFunc(e.Words, func(other string) bool { return strings.EqualFold(other, word) }) {
			continue
		}
		e.Words = append(e.Words, word)
	}
	if HasSecret(e.Title + "\n" + e.Text + "\n" + strings.Join(e.Words, "\n")) {
		return Entry{}, Sensitive
	}
	return e, nil
}

func (b *Book) at(id string) int {
	return slices.IndexFunc(b.Entries, func(e Entry) bool { return e.ID == id })
}

// Find returns an entry, or nil.
func (b *Book) Find(id string) *Entry {
	if at := b.at(id); at >= 0 {
		return &b.Entries[at]
	}
	return nil
}

// Save adds an entry, or changes the one with the ID. A changed entry is new again. The
// revision is that of the entry the author has seen, and zero leaves it unchecked.
func (b *Book) Save(id string, revision int64, e Entry) (Entry, error) {
	if id == "" {
		if same := b.same(e); same != nil {
			return Entry{}, Same{*same}
		}
		for e.ID == "" || b.at(e.ID) >= 0 {
			e.ID = strings.ToLower(rand.Text()[:6])
		}
		e.Revision = 1
	} else {
		at := b.at(id)
		if at < 0 {
			return Entry{}, Gone
		}
		old := b.Entries[at]
		if old.By == Developer && e.By != Developer {
			return Entry{}, Theirs
		}
		if revision != 0 && revision != old.Revision {
			return Entry{}, Changed
		}
		e.ID, e.Revision = old.ID, old.Revision+1
		// It still comes from where it was found out.
		e.Run, e.Source = cmp.Or(old.Run, e.Run), cmp.Or(old.Source, e.Source)
		b.Entries = slices.Delete(b.Entries, at, at+1)
	}
	b.Entries = slices.Insert(b.Entries, 0, e)
	return e, nil
}

// Delete takes an entry out of the book and returns it with its place.
func (b *Book) Delete(id, by string) (Entry, int, error) {
	at := b.at(id)
	if at < 0 {
		return Entry{}, 0, Gone
	}
	e := b.Entries[at]
	if e.By == Developer && by != Developer {
		return Entry{}, 0, Theirs
	}
	b.Entries = slices.Delete(b.Entries, at, at+1)
	return e, at, nil
}

// same finds an entry that says what the new one says. Agents write a fact down again when
// they have not searched for it.
func (b *Book) same(e Entry) *Entry {
	title, all := stems(e.Title), stems(e.Title+" "+e.Text)
	for i := range b.Entries {
		old := &b.Entries[i]
		if alike(title, stems(old.Title)) >= 0.99 || len(all) > 5 && alike(all, stems(old.Title+" "+old.Text)) > 0.75 {
			return old
		}
	}
	return nil
}

// alike is the share of the words that two texts have in common.
func alike(a, b map[string]bool) float64 {
	both := 0
	for word := range a {
		if b[word] {
			both++
		}
	}
	if all := len(a) + len(b) - both; all > 0 {
		return float64(both) / float64(all)
	}
	return 0
}

func stems(text string) map[string]bool {
	set := map[string]bool{}
	for _, word := range Words(text) {
		if !common[word] {
			set[stem(word)] = true
		}
	}
	return set
}
