package trackers

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// White space, quotes, the brackets of a tag and invisible signs end an address, and so does a backslash.
var addressRe = regexp.MustCompile(`^https?://[^\s\pC<>"'\x60\\]+`)

// webAddress returns the address that a text begins with. The signs after it belong to its sentence, and so does a bracket
// that opens before the address. An underscore can end the name of a video or a document. The window finds the addresses
// of a ticket by the same rules (address.ts).
func webAddress(text string) string {
	address := addressRe.FindString(text)
	extra := map[rune]int{}
	for _, pair := range []string{"()", "[]", "{}"} {
		extra[rune(pair[1])] = strings.Count(address, pair[1:]) - strings.Count(address, pair[:1])
	}
	for address != "" {
		sign, size := utf8.DecodeLastRuneInString(address)
		if left, closes := extra[sign]; closes {
			if left < 1 {
				break
			}
			extra[sign]--
		} else if !strings.ContainsRune(".,:;!?*~|([{", sign) && (sign < utf8.RuneSelf || !unicode.IsPunct(sign)) {
			break
		}
		address = address[:len(address)-size]
	}
	return address
}
