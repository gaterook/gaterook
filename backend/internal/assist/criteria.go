package assist

import (
	"regexp"
	"strings"
)

var (
	acceptance = regexp.MustCompile(`(?i)^#{0,6}\s*[*_]{0,2}acceptance criteria:?[*_]{0,2}:?$`)
	// A list of GitHub can have boxes to tick.
	criterion = regexp.MustCompile(`^(?:[-*•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?`)
)

// Criteria reads the acceptance criteria out of a description: the list below their heading.
// The window takes that list out of the text, so it wants nothing after it. Here an agent reads
// the whole text as well, so the list only ends with the first line that is no part of it.
func Criteria(text string) (list []string) {
	found := false
	for line := range strings.Lines(text) {
		line = strings.TrimSpace(line)
		mark := criterion.FindString(line)
		switch {
		case !found:
			found = acceptance.MatchString(line)
		case mark != "":
			if c := strings.TrimSuffix(strings.TrimSpace(line[len(mark):]), "."); c != "" {
				list = append(list, c)
			}
		case line != "" && (len(list) > 0 || strings.HasPrefix(line, "#")):
			return list
		}
	}
	return list
}
