package assist

import (
	"regexp"
	"slices"
	"strings"
)

// Guard is a kind of change that the developer wants to see before it is merged.
type Guard struct {
	ID, Name string
	// paths and lines tell a change of this kind by the names of its files and by what it adds.
	paths, lines *regexp.Regexp
}

// part is a whole word in a path, so that "auth" is not found in "author".
func part(words string) *regexp.Regexp {
	return regexp.MustCompile(`(?i)(^|[/._-])(` + words + `)s?([/._-]|$)`)
}

// Large is the guard for big changes, which nobody can tell by a file.
const Large = "large"

// MaxLines is where a change is large. Added and removed lines count.
const MaxLines = 800

// Guards are all kinds that GateRook can tell from a patch without a model. The order is that
// of Settings.
var Guards = []Guard{
	{ID: "payments", Name: "payments", paths: part(`payment|refund|billing|invoice|checkout|stripe|paypal|payout|subscription`)},
	{ID: "access", Name: "sign-in or permissions", paths: part(`auth|authn|authz|oauth|login|signin|sign-in|session|permission|credential|password|secret|token|acl|rbac|iam|policy|policies`)},
	{ID: "migrations", Name: "the database schema", paths: regexp.MustCompile(`(?i)(^|/)(migrations?|flyway|liquibase|alembic|schema)(/|\.)|(^|/)V\d+(_\d+)*__[^/]*\.sql$`),
		lines: regexp.MustCompile(`(?i)\b(alter|drop|create)\s+(table|index|column|database|schema)\b`)},
	{ID: "deleting", Name: "what deletes data", lines: regexp.MustCompile(`(?i)\b(delete\s+from|truncate\s+(table\s+)?\w|drop\s+(table|column|database)|deleteMany|dropCollection|rm\s+-[a-z]*r[a-z]*f|FLUSHALL|FLUSHDB)\b`)},
	{ID: "delivery", Name: "how the project is built and released", paths: regexp.MustCompile(`(?i)(^|/)(\.github/workflows|\.gitlab-ci|\.circleci|jenkinsfile|deploy(ment)?|terraform|helm|k8s|kubernetes|ansible)([/._-]|$)|\.tf$`)},
	{ID: Large, Name: "more than 800 lines"},
}

// Usual are the guards that are on until the developer changes them.
func Usual() []string {
	ids := make([]string, 0, len(Guards))
	for _, g := range Guards {
		ids = append(ids, g.ID)
	}
	return ids
}

// changes reads a patch: the files that it names, the text that it adds and how many lines it
// adds and removes.
func changes(patch string) (paths []string, added string, lines int) {
	var text strings.Builder
	for line := range strings.Lines(patch) {
		line = strings.TrimRight(line, "\r\n")
		switch {
		case strings.HasPrefix(line, "+++ "), strings.HasPrefix(line, "--- "):
			if name := clean(line[4:]); name != "" && !slices.Contains(paths, name) {
				paths = append(paths, name)
			}
		case strings.HasPrefix(line, "rename to "), strings.HasPrefix(line, "rename from "):
			_, name, _ := strings.Cut(line, " ")
			_, name, _ = strings.Cut(name, " ")
			if !slices.Contains(paths, name) {
				paths = append(paths, name)
			}
		case strings.HasPrefix(line, "+"):
			lines++
			text.WriteString(line[1:] + "\n")
		case strings.HasPrefix(line, "-"):
			lines++
		}
	}
	return paths, text.String(), lines
}

// Touched names what a patch changes of the kinds that the developer has chosen. A patch that
// is cut off cannot be judged, so every kind counts then.
func Touched(patch string, cut bool, chosen []string) (names []string) {
	paths, added, lines := changes(patch)
	for _, g := range Guards {
		if !slices.Contains(chosen, g.ID) {
			continue
		}
		hit := cut || g.ID == Large && lines > MaxLines ||
			g.paths != nil && slices.ContainsFunc(paths, g.paths.MatchString) ||
			g.lines != nil && g.lines.MatchString(added)
		if hit {
			names = append(names, g.Name)
		}
	}
	return names
}

// clean is the name of a file in the head of a patch.
func clean(name string) string {
	name, _, _ = strings.Cut(name, "\t")
	name = strings.Trim(name, `"`)
	if name == "/dev/null" {
		return ""
	}
	if _, rest, ok := strings.Cut(name, "/"); ok && len(name) > 2 && name[1] == '/' {
		return rest
	}
	return name
}
