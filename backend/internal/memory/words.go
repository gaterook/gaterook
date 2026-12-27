package memory

import (
	"slices"
	"strings"
	"unicode"
)

// Words splits a text into words in lower case. A name in code counts as a whole and in its
// parts, so webhookTest is found by itself, by webhook and by test.
func Words(text string) []string {
	var list []string
	var run []rune
	flush := func() {
		if len(run) == 0 {
			return
		}
		list = append(list, lower(run))
		if parts := split(run); len(parts) > 1 {
			for _, part := range parts {
				if len(part) > 1 {
					list = append(list, lower(part))
				}
			}
		}
		run = run[:0]
	}
	for _, r := range text {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			run = append(run, r)
		case unicode.IsMark(r):
			// An accent on its own changes no word.
		default:
			flush()
		}
	}
	flush()
	return list
}

func lower(word []rune) string {
	return strings.ReplaceAll(strings.ToLower(string(word)), "ё", "е")
}

// split finds the parts of a name such as OrderSyncJob, HTTPServer or V214.
func split(word []rune) [][]rune {
	var parts [][]rune
	from := 0
	for i := 1; i < len(word); i++ {
		before, now := word[i-1], word[i]
		cut := unicode.IsLower(before) && unicode.IsUpper(now) || unicode.IsLetter(before) != unicode.IsLetter(now) ||
			unicode.IsUpper(before) && unicode.IsUpper(now) && i+1 < len(word) && unicode.IsLower(word[i+1])
		if cut {
			parts, from = append(parts, word[from:i]), i
		}
	}
	return append(parts, word[from:])
}

// Words that a question has and that say nothing about its subject.
var common = func() map[string]bool {
	set := map[string]bool{}
	for _, word := range strings.Fields(`a an and are as at be been but by can could did do does for from had has have how i if in into is it its
		me my no not of on or our should so than that the their them then there these they this to up us was we were what when where which who why
		will with would you your about after all also any before just more most only other out over same some such too under very
		и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему
		теперь когда даже ну ли если уже или ни быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они тут где есть
		надо ней для мы тебя их чем была сам чтоб чтобы без будто чего раз тоже себе под будет тогда кто этот того потому этого какой ним здесь
		этом один почти мой тем нее сейчас были куда зачем при наконец два об другой хоть после над больше тот через эти нас про всего них какая
		много разве эту моя свою этой перед иногда лучше чуть том нельзя такой им более всегда конечно всю между это нужно надо`) {
		set[word] = true
	}
	return set
}()

// stem takes the ending off a word, so that its forms are one. The rest need not be a word.
func stem(word string) string {
	runes := []rune(word)
	if len(runes) < 4 {
		return word
	}
	switch {
	case unicode.Is(unicode.Cyrillic, runes[0]):
		return string(russian(runes))
	case runes[0] < 128:
		return english(word)
	}
	return word
}

// english takes off the common endings. It doubles no work of a dictionary: what it joins
// too much ranks below the exact word.
func english(w string) string {
	const least = 3
	cut := func(ending, with string) bool {
		if rest, ok := strings.CutSuffix(w, ending); ok && len(rest) >= least {
			w = rest + with
			return true
		}
		return false
	}
	switch {
	case cut("sses", "ss"), cut("ies", "y"), strings.HasSuffix(w, "ss"), strings.HasSuffix(w, "us"), strings.HasSuffix(w, "is"):
	case cut("s", ""):
	}
	single := func() {
		// A doubled letter before the ending, as in running.
		if n := len(w); n > least && w[n-1] == w[n-2] && !strings.ContainsRune("lsz", rune(w[n-1])) {
			w = w[:n-1]
		}
	}
	switch {
	case cut("ied", "y"):
	case cut("ing", ""), cut("ed", ""):
		if strings.HasSuffix(w, "at") || strings.HasSuffix(w, "bl") || strings.HasSuffix(w, "iz") {
			w += "e"
		} else {
			single()
		}
	}
	_ = cut("ation", "") || cut("ator", "") || cut("ate", "") || cut("ion", "")
	_ = cut("ment", "") || cut("ness", "") || cut("ful", "") || cut("ly", "") || cut("able", "") || cut("ure", "")
	if n := len(w); n > least && w[n-1] == 'e' {
		w = w[:n-1]
	}
	return w
}

// The endings of the Snowball stemmer for Russian. An A stands for those that need an а or a я before them.
var (
	gerunds     = endings("ившись ывшись ивши ывши ив ыв")
	gerundsA    = endings("вшись вши в")
	reflexives  = endings("ся сь")
	adjectives  = endings("ими ыми его ого ему ому ее ие ые ое ей ий ый ой ем им ым ом их ых ую юю ая яя ою ею")
	participle  = endings("ующ ивш ывш")
	participleA = endings("ем нн вш ющ щ")
	verbs       = endings("ейте уйте ила ыла ена ите или ыли ило ыло ено ует уют ены ить ыть ишь ей уй ил ыл им ым ен ят ит ыт ую ю")
	verbsA      = endings("ете йте ешь нно ла на ли ло но ет ют ны ть ем й л н")
	nouns       = endings("иями ями ами ией иям ием иях ев ов ие ье еи ии ей ой ий ям ем ам ом ах ях ию ью ия ья а е и й о у ы ь ю я")
)

func endings(text string) [][]rune {
	var list [][]rune
	for _, ending := range strings.Fields(text) {
		list = append(list, []rune(ending))
	}
	// The longest one counts.
	slices.SortStableFunc(list, func(a, b []rune) int { return len(b) - len(a) })
	return list
}

func vowel(r rune) bool { return strings.ContainsRune("аеиоуыэюя", r) }

// russian follows the Snowball stemmer.
func russian(w []rune) []rune {
	rv := len(w)
	for i, r := range w {
		if vowel(r) {
			rv = i + 1
			break
		}
	}
	// After the first consonant that follows a vowel.
	after := func(from int) int {
		for i := from; i+1 < len(w); i++ {
			if vowel(w[i]) && !vowel(w[i+1]) {
				return i + 2
			}
		}
		return len(w)
	}
	r2 := after(after(0))
	ends := func(ending []rune) bool {
		from := len(w) - len(ending)
		return from >= rv && string(w[from:]) == string(ending)
	}
	cut := func(list [][]rune, afterA bool) bool {
		for _, ending := range list {
			if !ends(ending) {
				continue
			}
			from := len(w) - len(ending)
			if afterA && (from <= rv || w[from-1] != 'а' && w[from-1] != 'я') {
				continue
			}
			w = w[:from]
			return true
		}
		return false
	}
	if !cut(gerunds, false) && !cut(gerundsA, true) {
		cut(reflexives, false)
		if cut(adjectives, false) {
			_ = cut(participle, false) || cut(participleA, true)
		} else {
			_ = cut(verbs, false) || cut(verbsA, true) || cut(nouns, false)
		}
	}
	if ends([]rune("и")) {
		w = w[:len(w)-1]
	}
	for _, ending := range endings("ость ост") {
		if from := len(w) - len(ending); from >= r2 && ends(ending) {
			w = w[:from]
			break
		}
	}
	for _, ending := range endings("ейше ейш") {
		if ends(ending) {
			w = w[:len(w)-len(ending)]
			break
		}
	}
	if ends([]rune("нн")) {
		w = w[:len(w)-1]
	} else if ends([]rune("ь")) {
		w = w[:len(w)-1]
	}
	return w
}
