package assist

import (
	"slices"
	"strings"
	"testing"
)

func TestTheWayOfATask(t *testing.T) {
	for name, c := range map[string]struct {
		facts Facts
		step  Step
		why   string
	}{
		"new work is tested":                        {Facts{Changed: true, Merges: true}, Test, ""},
		"an answer without changes needs nothing":   {Facts{Merges: true}, Rest, ""},
		"unfinished work goes on":                   {Facts{Changed: true, Unfinished: true}, Continue, ""},
		"unfinished work that stands still":         {Facts{Changed: true, Unfinished: true, Idle: MaxIdle}, Rest, "not finished"},
		"an error is tried again":                   {Facts{Broken: true, Retries: 1}, Continue, ""},
		"but not for ever":                          {Facts{Broken: true, Retries: MaxRetries}, Rest, "5 times"},
		"a test with an error is made again":        {Facts{Broken: true, Testing: true, Retries: 1}, Test, ""},
		"a test that changes the files each time":   {Facts{Changed: true, Retries: MaxRetries}, Rest, "without a result"},
		"a problem is fixed":                        {Facts{Changed: true, Test: "failed", Fixes: 2}, Fix, ""},
		"a problem that stays":                      {Facts{Changed: true, Test: "failed", Fixes: MaxFixes}, Rest, "after 3 fixes"},
		"fixes that change nothing":                 {Facts{Changed: true, Test: "failed", Idle: MaxIdle}, Rest, "changed nothing"},
		"work that nobody could test":               {Facts{Changed: true, Test: "blocked", Why: "No port was free."}, Rest, "No port was free."},
		"tested work is merged":                     {Facts{Changed: true, Test: "passed", Merges: true}, Merge, ""},
		"where the developer merges":                {Facts{Changed: true, Test: "passed"}, Rest, "You merge in this project"},
		"what the developer keeps":                  {Facts{Changed: true, Test: "passed", Merges: true, Touches: []string{"payments", "the database schema"}}, Rest, "payments and the database schema"},
		"work in a folder of the developer":         {Facts{Changed: true, Test: "passed", Merges: true, Placed: true, Touches: []string{"payments"}}, Rest, ""},
		"a merge that did not go through":           {Facts{Changed: true, Test: "passed", Merges: true, Tried: true}, Rest, "did not go through"},
		"too many steps without the developer":      {Facts{Changed: true, Merges: true, Turns: MaxTurns}, Rest, "12 steps"},
		"a test that was cut short is carried out":  {Facts{Changed: true, Test: "stopped", Merges: true}, Test, ""},
		"no merge before the test, whatever it is":  {Facts{Changed: true, Merges: true, Touches: []string{"payments"}}, Test, ""},
		"an error comes before everything but time": {Facts{Broken: true, Changed: true, Test: "passed", Merges: true}, Continue, ""},
	} {
		got := Next(c.facts)
		if got.Step != c.step || c.why == "" && got.Why != "" || !strings.Contains(got.Why, c.why) {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func patch(path string, lines ...string) string {
	return "diff --git a/" + path + " b/" + path + "\n--- a/" + path + "\n+++ b/" + path + "\n@@ -1 +1 @@\n" + strings.Join(lines, "\n") + "\n"
}

func TestAPatchTellsWhatTheDeveloperKeeps(t *testing.T) {
	all := Known()
	for name, c := range map[string]struct {
		patch string
		want  []string
	}{
		"a page":              {patch("src/orders/list.tsx", "+const a = 1"), nil},
		"an author":           {patch("src/authors/author.ts", "+const a = 1"), nil},
		"a refund":            {patch("src/refunds/RefundJob.kt", "+retry()"), []string{"payments"}},
		"a sign-in":           {patch("internal/auth/login.go", "+x"), []string{"sign-in or permissions"}},
		"a migration":         {patch("db/migrations/0012_orders.sql", "+ALTER TABLE orders ADD note text"), []string{"the database schema"}},
		"a versioned script":  {patch("resources/V12__orders.sql", "+select 1"), []string{"the database schema"}},
		"a query that erases": {patch("src/jobs/cleanup.ts", "+await db.query('DELETE FROM carts WHERE old')"), []string{"what deletes data"}},
		"a workflow":          {patch(".github/workflows/ci.yml", "+on: push"), []string{"how the project is built and released"}},
		"a removed query":     {patch("src/jobs/cleanup.ts", "-await db.query('DELETE FROM carts')"), nil},
		"many lines":          {patch("src/a.ts", slices.Repeat([]string{"+x"}, MaxLines+1)...), []string{"more than 800 lines"}},
		"a file that moved":   {"diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to src/billing/a.ts\n", []string{"payments"}},
		"a name of a class":   {patch("src/main/java/com/acme/PaymentService.java", "+x"), []string{"payments"}},
		"words in one name":   {patch("src/app/AuthGuard.ts", "+x"), []string{"sign-in or permissions"}},
		"a long first word":   {patch("src/HTTPLoginFilter.kt", "+x"), []string{"sign-in or permissions"}},
		"a page of authors":   {patch("src/app/AuthorList.ts", "+x"), nil},
		"an emptied table":    {patch("src/jobs/cleanup.ts", "+await db.query('TRUNCATE TABLE carts')"), []string{"what deletes data"}},
		"a removed folder":    {patch("scripts/clean.sh", "+rm -f -R /srv/files"), []string{"what deletes data"}},
		"a removed file":      {patch("scripts/clean.sh", "+rm -f build.log"), nil},
		"a script of Rails":   {patch("db/migrate/20270104_add_note.rb", "+add_column :orders, :note"), []string{"the database schema"}},
		"a container":         {patch("services/api/Dockerfile", "+FROM scratch"), []string{"how the project is built and released"}},
		"a file with no text": {"diff --git a/src/auth/prod.p12 b/src/auth/prod.p12\nindex 1..2 100644\nBinary files a/src/auth/prod.p12 and b/src/auth/prod.p12 differ\n", []string{"sign-in or permissions"}},
		"a file that runs":    {"diff --git a/deploy/run.sh b/deploy/run.sh\nold mode 100644\nnew mode 100755\n", []string{"how the project is built and released"}},
		"a deleted file":      {"diff --git a/src/oauth/x.ts b/src/oauth/x.ts\n--- a/src/oauth/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n", []string{"sign-in or permissions"}},
	} {
		if got := Touched(c.patch, false, all); !slices.Equal(got, c.want) {
			t.Errorf("%s: %q", name, got)
		}
	}
	// Autopilot does everything but what users get.
	if got := Usual(Autopilot); !slices.Equal(got, []string{Main}) || len(Usual(Merging)) != len(Guards) {
		t.Error(got)
	}
	for branch, want := range map[string]bool{"main": true, "Master": true, "production": true, "prod": true, "develop": false, "v3": false, "release/4.2": false, "maintenance": false, "": false} {
		if Leads(branch) != want {
			t.Error(branch, !want)
		}
	}
	if got := Touched(patch("src/refunds/a.ts", "+x"), false, []string{"access"}); got != nil {
		t.Error("a kind that is off:", got)
	}
	if got := Touched("diff --git ", false, all); got != nil {
		t.Error("the end of a patch that is cut off:", got)
	}
	if got := Touched("", true, []string{"access", "payments"}); len(got) != 2 {
		t.Error("nobody can judge a patch that is cut off:", got)
	}
}

func TestCriteriaOfADescription(t *testing.T) {
	want := []string{"The reason shows on the page", "An empty one says None", "Support sees both"}
	list := "- The reason shows on the page.\n* An empty one says None.\n\n3) Support sees both"
	for name, text := range map[string]string{
		"a list at the end":        "Show the reason.\n\n## Acceptance criteria\n" + list,
		"text after the list":      "Acceptance criteria\n" + list + "\nRefunds before May have no reason.\nCode\n- D1",
		"a sentence before it":     "**Acceptance criteria:**\nAll of this has to be true:\n" + list,
		"boxes to tick":            "### Acceptance Criteria\r\n- [ ] The reason shows on the page\r\n- [x] An empty one says None\r\n- [X] Support sees both\r\n",
		"another section after it": "Acceptance criteria:\n" + list + "\n## Notes\n- Not one of them",
	} {
		if got := Criteria(text); !slices.Equal(got, want) {
			t.Errorf("%s: %q", name, got)
		}
	}
	for _, text := range []string{"", "Only words", "- A list\n- without its heading", "Acceptance criteria", "Acceptance criteria\n# Notes\n- Something else"} {
		if got := Criteria(text); len(got) != 0 {
			t.Errorf("%q: %q", text, got)
		}
	}
}

func TestEachLevelAddsToTheOneBefore(t *testing.T) {
	for i, low := range levels {
		for j, high := range levels {
			if high.Reaches(low) != (j >= i) || low.Lower(high) != levels[min(i, j)] {
				t.Error(low, high)
			}
		}
	}
	// Nothing unknown gives a right.
	if Level("everything").Reaches(Ideas) || Level("").Reaches(Ideas) || Merging.Lower("") != Merging || Merging.Lower("everything") != Merging {
		t.Error("an unknown level counts")
	}
}

func TestWhenAutopilotTakesNothingNew(t *testing.T) {
	for name, c := range map[string]struct {
		line Line
		want string
	}{
		"nothing is in the way": {Line{Waiting: MaxWaiting - 1, Ready: MaxReady - 1, Lost: MaxLost - 1}, ""},
		"too much waits":        {Line{Waiting: 5}, "while 5 things wait for you"},
		"a broken branch":       {Line{Failing: "Orders", Waiting: 9}, "until Orders passes its checks"},
		"a release is due":      {Line{Ready: 12}, "12 changes are ready"},
		"tasks that go nowhere": {Line{Lost: 3, Failing: "Orders"}, "the last 3 tasks"},
	} {
		if got := Brake(c.line); c.want == "" && got != "" || !strings.Contains(got, c.want) {
			t.Errorf("%s: %q", name, got)
		}
	}
}
