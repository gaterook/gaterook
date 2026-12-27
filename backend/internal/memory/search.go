package memory

import (
	"cmp"
	"math"
	"slices"
	"strings"
	"time"
)

// Doc is a text that can be found. Its fields count by their weight.
type Doc struct {
	Fields []Field
	Time   time.Time
}

type Field struct {
	Text   string
	Weight float64
}

func (e Entry) doc() Doc {
	return Doc{Fields: []Field{{e.Title, 3}, {strings.Join(e.Words, " "), 2}, {e.Text, 1}}, Time: e.Updated}
}

// Index finds texts by their words. Reading it is safe from several goroutines at once.
type Index struct {
	docs  []Doc
	size  []float64
	mean  float64
	terms map[string][]posting
	// The terms in order, for those that begin with a word, and by their stem.
	sorted []string
	stems  map[string][]string
}

type posting struct {
	doc  int
	mass float64
}

func NewIndex(docs []Doc) *Index {
	x := &Index{docs: docs, size: make([]float64, len(docs)), terms: map[string][]posting{}, stems: map[string][]string{}}
	for i, d := range docs {
		mass := map[string]float64{}
		for _, f := range d.Fields {
			for _, word := range Words(f.Text) {
				mass[word] += f.Weight
				x.size[i]++
			}
		}
		for word, m := range mass {
			x.terms[word] = append(x.terms[word], posting{i, m})
		}
		x.mean += x.size[i] / float64(len(docs))
	}
	x.mean = max(x.mean, 1)
	for word := range x.terms {
		x.sorted = append(x.sorted, word)
		x.stems[stem(word)] = append(x.stems[stem(word)], word)
	}
	slices.Sort(x.sorted)
	return x
}

// Index prepares the entries of a book for searches.
func (b *Book) Index() *Index {
	docs := make([]Doc, len(b.Entries))
	for i, e := range b.Entries {
		docs[i] = e.doc()
	}
	return NewIndex(docs)
}

// Hit is a text that a search has found.
type Hit struct {
	Doc   int
	Score float64
	// All tells that the text has every word of the search.
	All bool
	// Words counts how many of them it has.
	Words int
}

// How much a word of a text counts that is not the one of the search.
const (
	sameStem = 0.9
	nearStem = 0.7
	slip     = 0.6
	twoSlips = 0.4
)

// similar finds the words of the texts that one word of a search can mean: itself, its other
// forms and longer words that begin with it. Only when there are none, a word with almost the
// same stem counts, or one with a slip of the pen.
func (x *Index) similar(word string) map[string]float64 {
	found := map[string]float64{}
	add := func(term string, weight float64) { found[term] = max(found[term], weight) }
	if _, ok := x.terms[word]; ok {
		add(word, 1)
	}
	for _, term := range x.stems[stem(word)] {
		add(term, sameStem)
	}
	letters := len([]rune(word))
	if letters >= 2 {
		at, _ := slices.BinarySearch(x.sorted, word)
		for ; at < len(x.sorted) && strings.HasPrefix(x.sorted[at], word); at++ {
			add(x.sorted[at], 0.4+0.5*float64(letters)/float64(len([]rune(x.sorted[at]))))
		}
	}
	if len(found) > 0 || letters < 4 {
		return found
	}
	root := stem(word)
	for other, terms := range x.stems {
		short, long := root, other
		if len(short) > len(long) {
			short, long = long, short
		}
		if strings.HasPrefix(long, short) && len([]rune(short)) >= 4 && len([]rune(long))-len([]rune(short)) <= 2 {
			for _, term := range terms {
				add(term, nearStem)
			}
		}
	}
	if len(found) > 0 {
		return found
	}
	most := 1
	if letters >= 8 {
		most = 2
	}
	runes := []rune(word)
	for _, term := range x.sorted {
		other := []rune(term)
		if len(other) < 4 || other[0] != runes[0] || len(other)-letters > most || letters-len(other) > most {
			continue
		}
		switch slips(runes, other, most) {
		case 1:
			add(term, slip)
		case 2:
			add(term, twoSlips)
		}
	}
	return found
}

// slips counts the letters that are missing, extra, wrong or in the wrong order, up to one more
// than the most that count.
func slips(a, b []rune, most int) int {
	before, row := make([]int, len(b)+1), make([]int, len(b)+1)
	last := make([]int, len(b)+1)
	for j := range row {
		row[j] = j
	}
	for i := 1; i <= len(a); i++ {
		before, last, row = last, row, before
		row[0] = i
		least := i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			row[j] = min(last[j]+1, row[j-1]+1, last[j-1]+cost)
			if i > 1 && j > 1 && a[i-1] == b[j-2] && a[i-2] == b[j-1] {
				row[j] = min(row[j], before[j-2]+1)
			}
			least = min(least, row[j])
		}
		if least > most {
			return most + 1
		}
	}
	return row[len(b)]
}

// question has the words of a search, each once. Words such as "how" and "the" count only
// when there are no others.
func question(text string) []string {
	var all, telling []string
	for _, word := range Words(text) {
		if slices.Contains(all, word) {
			continue
		}
		all = append(all, word)
		if !common[word] {
			telling = append(telling, word)
		}
	}
	if len(telling) == 0 {
		return all
	}
	return telling
}

// Search ranks the texts by the words that they share with the search. A text that has all of
// them comes first. A rare word says more than a common one, and of texts that fit as well as
// each other the newer one comes first.
func (x *Index) Search(text string, now time.Time) []Hit {
	const k, b = 1.2, 0.4
	words := question(text)
	hits := map[int]*Hit{}
	for _, word := range words {
		mass := map[int]float64{}
		for term, weight := range x.similar(word) {
			for _, p := range x.terms[term] {
				mass[p.doc] += weight * p.mass
			}
		}
		rare := math.Log(1 + (float64(len(x.docs)-len(mass))+0.5)/(float64(len(mass))+0.5))
		for doc, m := range mass {
			h := hits[doc]
			if h == nil {
				h = &Hit{Doc: doc}
				hits[doc] = h
			}
			h.Words++
			h.Score += rare * m * (k + 1) / (m + k*(1-b+b*x.size[doc]/x.mean))
		}
	}
	list := make([]Hit, 0, len(hits))
	for _, h := range hits {
		h.All = h.Words == len(words)
		h.Score *= 0.4 + 0.6*float64(h.Words)/float64(len(words))
		if age := now.Sub(x.docs[h.Doc].Time); age >= 0 {
			h.Score *= 1 + 0.1*math.Exp2(-age.Hours()/24/90)
		}
		list = append(list, *h)
	}
	slices.SortFunc(list, func(a, b Hit) int {
		if a.All != b.All {
			if a.All {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(b.Score, a.Score), cmp.Compare(a.Doc, b.Doc))
	})
	// What has only a common word of a long question is noise.
	if len(list) > 0 {
		best := 0.0
		for _, h := range list {
			best = max(best, h.Score)
		}
		list = slices.DeleteFunc(list, func(h Hit) bool { return !h.All && h.Score < best/4 })
	}
	return list
}

// Passage is the part of a text that has most of what was searched for, up to a length.
func (x *Index) Passage(text, search string, length int) string {
	runes := []rune(text)
	if len(runes) <= length {
		return text
	}
	meant := map[string]bool{}
	for _, word := range question(search) {
		for term := range x.similar(word) {
			meant[term] = true
		}
	}
	best, from, start := 1, 0, 0
	for i := 0; i <= len(runes); i++ {
		// A sentence or a line ends here.
		if i < len(runes) && !(runes[i] == '\n' || strings.ContainsRune(".!?", runes[i]) && (i+1 == len(runes) || runes[i+1] == ' ' || runes[i+1] == '\n')) {
			continue
		}
		seen := map[string]bool{}
		for _, word := range Words(string(runes[start:min(start+length, len(runes))])) {
			if meant[word] {
				seen[stem(word)] = true
			}
		}
		if len(seen) >= best {
			best, from = len(seen), start
		}
		start = min(i+1, len(runes))
	}
	part := strings.TrimSpace(string(runes[from:min(from+length, len(runes))]))
	if from > 0 {
		part = "…" + part
	}
	if from+length < len(runes) {
		part = strings.TrimRight(part, " ") + "…"
	}
	return part
}
