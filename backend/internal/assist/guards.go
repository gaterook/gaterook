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

// part is a whole word in a path, so that "auth" is not found in "author". Names in camel case
// have a hyphen between their words by then, see apart.
func part(words string) *regexp.Regexp {
	return regexp.MustCompile(`(?i)(^|[/._-])(` + words + `)s?([/._-]|$)`)
}

var (
	lowerUpper = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	upperWord  = regexp.MustCompile(`([A-Z]+)([A-Z][a-z])`)
)

// apart puts a hyphen between the words of a name: PaymentService.java has two of them.
func apart(path string) string {
	return upperWord.ReplaceAllString(lowerUpper.ReplaceAllString(path, "$1-$2"), "$1-$2")
}

// Large is the guard for big changes, which nobody can tell by a file. Main is the one for what
// goes into a branch that users get, whatever it changes.
const (
	Large = "large"
	Main  = "main"
)

// MaxLines is where a change is large. Added and removed lines count.
const MaxLines = 800

// Guards are all kinds that GateRook can tell from a patch without a model. The order is that
// of Settings.
var Guards = []Guard{
	{ID: Main},
	{ID: "payments", Name: "payments", paths: part(`payment|refund|billing|invoice|checkout|stripe|paypal|payout|subscription`)},
	{ID: "access", Name: "sign-in or permissions", paths: part(`auth|authn|authz|oauth|login|signin|sign-in|session|permission|credential|password|secret|token|acl|rbac|iam|policy|policies`)},
	{ID: "migrations", Name: "the database schema", paths: regexp.MustCompile(`(?i)(^|/)(migrations?|migrate|flyway|liquibase|alembic|schema)(/|\.)|(^|/)V\d+(_\d+)*__[^/]*\.sql$`),
		lines: regexp.MustCompile(`(?i)\b(alter|drop|create)\s+(table|index|column|database|schema)\b`)},
	{ID: "deleting", Name: "what deletes data", lines: regexp.MustCompile(`(?i)\b(delete\s+from|truncate\s+(table\s+)?\w+|drop\s+(table|column|database|schema)|deleteMany|dropCollection|rm\s+(-\S+\s+)*(-[a-z]*r[a-z]*|--recursive)|FLUSHALL|FLUSHDB)\b`)},
	{ID: "delivery", Name: "how the project is built and released", paths: regexp.MustCompile(`(?i)(^|/)(\.github/workflows|\.gitlab-ci|\.circleci|jenkinsfile|dockerfile|(docker-)?compose|deploy(ment)?|terraform|helm|k8s|kubernetes|ansible)([/._-]|$)|\.tf$`)},
	{ID: Large, Name: "more than 800 lines"},
}

// Usual are the guards that are on until the developer changes them. Autopilot is there to do
// everything, so only the branch that users get and the release stay with them. The page of a
// release names the tasks that change something of the other kinds.
func Usual(level Level) []string {
	if level == Autopilot {
		return []string{Main}
	}
	return Known()
}

// Known are the IDs of all guards.
func Known() []string {
	ids := make([]string, 0, len(Guards))
	for _, g := range Guards {
		ids = append(ids, g.ID)
	}
	return ids
}

// Leads tells whether users get what is in a branch. Such a branch has one of a few names.
func Leads(branch string) bool {
	return slices.Contains([]string{"main", "master", "production", "prod"}, strings.ToLower(branch))
}

// changes reads a patch: the files that it names, the text that it adds and how many lines it
// adds and removes.
func changes(patch string) (paths []string, added string, lines int) {
	var text strings.Builder
	add := func(name string) {
		if name != "" && !slices.Contains(paths, name) {
			paths = append(paths, name)
		}
	}
	for line := range strings.Lines(patch) {
		line = strings.TrimRight(line, "\r\n")
		switch {
		case strings.HasPrefix(line, "diff --git "):
			// A file without text, or with other rights alone, stands nowhere else. Its two names are
			// equal, and those of a file that has moved follow.
			if both := line[len("diff --git "):]; both != "" && both[len(both)/2] == ' ' {
				add(clean(both[len(both)/2+1:]))
			}
		case strings.HasPrefix(line, "+++ "), strings.HasPrefix(line, "--- "):
			add(clean(line[4:]))
		case strings.HasPrefix(line, "rename to "), strings.HasPrefix(line, "rename from "):
			_, name, _ := strings.Cut(line, " ")
			_, name, _ = strings.Cut(name, " ")
			add(strings.Trim(name, `"`))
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
		if g.ID == Main || !slices.Contains(chosen, g.ID) {
			continue
		}
		hit := cut || g.ID == Large && lines > MaxLines ||
			g.paths != nil && slices.ContainsFunc(paths, func(path string) bool { return g.paths.MatchString(path) || g.paths.MatchString(apart(path)) }) ||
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
