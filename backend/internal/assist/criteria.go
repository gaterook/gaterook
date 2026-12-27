package assist

import (
	"regexp"
	"strings"
)

var (
	acceptance = regexp.MustCompile(`(?i)^#{0,6}\s*acceptance criteria:?$`)
	criterion  = regexp.MustCompile(`^(?:[-*•]|\d+[.)])\s+`)
)

// Criteria reads the acceptance criteria out of a description, as the window does. Anything
// that is not a plain list below its heading stays text, and there are none then.
func Criteria(text string) (list []string) {
	found := false
	for line := range strings.Lines(text) {
		line = strings.TrimSpace(line)
		switch {
		case !found:
			found = acceptance.MatchString(line)
		case line == "":
		case !criterion.MatchString(line):
			return nil
		default:
			if c := strings.TrimSuffix(strings.TrimSpace(criterion.ReplaceAllString(line, "")), "."); c != "" {
				list = append(list, c)
			}
		}
	}
	return list
}
