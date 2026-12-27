package workspace

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/memory"
)

type ask = agents.MemoryAction

// colleagues are runs whose agents work side by side: two of one task, one of another task in the
// same project, a chat that is linked to the first task, and work in another project.
type colleagues struct {
	*testing.T
	s *Service
}

func office(t *testing.T) *colleagues {
	c := &colleagues{t, twoApps(t, run{})}
	at := time.Date(2026, 12, 27, 14, 0, 0, 0, time.UTC)
	member := func(id, agent, project, ticket, title string) run {
		return run{Binding: agent + " account", Messages: []message{{Role: "You", Text: "Begin", Time: at}}, summary: summary{ID: id, Agent: agent, Project: project, Ticket: ticket, Title: title, Status: "Running", Revision: 1}}
	}
	linked := member("chat", "codex", "pay", "", "Why do refunds hang?")
	linked.Linked = "jira:1"
	change(t, c.s, func(st *state) {
		st.Projects = []Project{{ID: "pay", Name: "Payments"}, {ID: "web", Name: "Web"}}
		st.Runs = []run{
			member("first", "codex", "pay", "jira:1", "PAY-1 · Retry failed refunds"), member("second", "cursor", "pay", "jira:1", "PAY-1 · Retry failed refunds"),
			member("other", "codex", "pay", "jira:2", "PAY-2 · Show the reason"), linked, member("web", "codex", "web", "jira:3", "WEB-3 · Dates"), member("loose", "codex", "", "", "A question"),
		}
	})
	for _, id := range []string{"first", "second", "other", "chat", "web", "loose"} {
		c.s.turns[id] = &turn{cancel: func() {}}
	}
	return c
}

func (c *colleagues) run(id string) *run {
	c.Helper()
	return stored(c.T, c.s, id)
}

func (c *colleagues) does(id string, a ask) (string, error) {
	c.Helper()
	return c.s.remember(c.Context(), c.Context(), c.run(id), c.s.turns[id], a)
}

func (c *colleagues) must(id string, a ask) string {
	c.Helper()
	text, err := c.does(id, a)
	if err != nil {
		c.Fatal(id, a, err)
	}
	return text
}

// saves returns the ID of the new entry.
func (c *colleagues) saves(id, scope, title, text string) string {
	c.Helper()
	_, rest, _ := strings.Cut(c.must(id, ask{Action: "save", Scope: scope, Title: title, Text: text}), "Saved as ")
	return strings.Fields(rest)[0]
}

func (c *colleagues) window(method string, input map[string]any) (any, error) {
	c.Helper()
	return c.s.Handle(c.Context(), method, encodeRun(c.T, input))
}

func (c *colleagues) titles(input map[string]any) []string {
	c.Helper()
	v, err := c.window("memory.list", input)
	if err != nil {
		c.Fatal(err)
	}
	titles := []string{}
	for _, e := range v.(map[string]any)["entries"].([]entryView) {
		titles = append(titles, e.Title)
	}
	return titles
}

func TestTheMemoryOfATaskStaysInItAndThatOfAProjectDoesNot(t *testing.T) {
	c := office(t)
	c.saves("first", agents.OfTask, "Refund 2048 always fails on dev", "Use it to test the retry.")
	id := c.saves("second", agents.OfProject, "The webhook tests need Docker", "They start a stand-in for the provider.")
	for who, want := range map[string][2]bool{
		"first": {true, true}, "second": {true, true}, "chat": {true, true}, "other": {false, true}, "web": {false, false}, "loose": {false, false},
	} {
		if got := c.must(who, ask{Action: "search", Query: "failing refund"}); strings.Contains(got, "2048") != want[0] {
			t.Errorf("%s and the task: %s", who, got)
		}
		if got := c.must(who, ask{Action: "search", Query: "webhook test"}); strings.Contains(got, "Docker") != want[1] {
			t.Errorf("%s and the project: %s", who, got)
		}
		text, err := c.does(who, ask{Action: "read", ID: id})
		if want[1] != (err == nil) || want[1] != strings.Contains(text, "stand-in") {
			t.Errorf("%s read %q %v", who, text, err)
		}
		// A new session has it without asking.
		st, _, err := c.s.read()
		if err != nil {
			t.Fatal(err)
		}
		begins := c.s.recall(st, st.find(who), "Retry the failed refund webhook tests")
		if strings.Contains(begins, "2048") != want[0] || strings.Contains(begins, "Docker") != want[1] || (begins == "") != (want == [2]bool{}) {
			t.Errorf("%s begins with %q", who, begins)
		}
	}
	if _, err := c.does("loose", ask{Action: "save", Scope: agents.OfProject, Title: "Lost"}); err != noProject {
		t.Error(err)
	}
	// The names of the records are not sealed, so they say nothing.
	if taskBook("ticket/jira:1") == taskBook("ticket/jira:2") || strings.Contains(taskBook("ticket/jira:1"), "jira") {
		t.Error(taskBook("ticket/jira:1"))
	}
}

func TestAnAgentWritesOnlyWhatIsItsOwn(t *testing.T) {
	c := office(t)
	id := c.saves("first", agents.OfProject, "Dev uses the sandbox", "Refunds never reach a bank.")
	// Any agent corrects what an agent has written.
	c.must("second", ask{Action: "save", ID: id, Title: "Dev uses the sandbox of the provider", Text: "Refunds never reach a bank."})
	v, err := c.window("memory.put", map[string]any{"project": "pay", "title": "Support reads the admin", "text": "Write plain words."})
	if err != nil {
		t.Fatal(err)
	}
	theirs := v.(entryView).ID
	for _, a := range []ask{{Action: "save", ID: theirs, Title: "Support reads the log"}, {Action: "forget", ID: theirs}} {
		if _, err := c.does("first", a); !errors.Is(err, memory.Theirs) {
			t.Error("changed the entry of the developer", a, err)
		}
	}
	if got := c.must("other", ask{Action: "search", Query: "support"}); !strings.Contains(got, `"by":"developer"`) {
		t.Error(got)
	}
	for title, a := range map[string]ask{
		"a password": {Action: "save", Scope: agents.OfProject, Title: "Sign in on dev", Text: "password: hunter2"}, "no title": {Action: "save", Scope: agents.OfTask, Title: " "},
		"a fact twice": {Action: "save", Scope: agents.OfProject, Title: "dev uses the sandbox of the provider"}, "another entry": {Action: "read", ID: "nobody"},
	} {
		if text, err := c.does("first", a); err == nil {
			t.Error("accepted", title, text)
		}
	}
	// The developer can keep the project for themselves. The task stays open to agents.
	if _, err := c.window("memory.agents", map[string]any{"project": "pay", "agents": false}); err != nil {
		t.Fatal(err)
	}
	for _, a := range []ask{{Action: "save", Scope: agents.OfProject, Title: "New"}, {Action: "forget", ID: id}} {
		if _, err := c.does("first", a); err != onlyReads {
			t.Error(a, err)
		}
	}
	c.saves("first", agents.OfTask, "Still possible", "")
	c.must("first", ask{Action: "forget", ID: c.saves("first", agents.OfTask, "A guess", "")})
	if got := c.titles(map[string]any{"run": "second"}); !slices.Equal(got, []string{"Still possible"}) {
		t.Error(got)
	}
}

func TestOnlyATurnUnderWayReachesTheMemory(t *testing.T) {
	c := office(t)
	id := c.saves("first", agents.OfProject, "Dev uses the sandbox", "")
	save, search := ask{Action: "save", Scope: agents.OfTask, Title: "Too late"}, ask{Action: "search", Query: "sandbox"}
	for title, spoil := range map[string]func(*state){
		"another account":    func(st *state) { st.Bindings["codex"] = "another" },
		"a finished turn":    func(st *state) { st.find("first").Status = "In review" },
		"a deleted run":      func(st *state) { st.Runs = slices.DeleteFunc(st.Runs, func(r run) bool { return r.ID == "first" }) },
		"a removed app":      func(st *state) { st.Connected["codex"] = false },
		"an agent that left": func(st *state) { st.find("first").Agent = "cursor" },
	} {
		st, _, err := c.s.read()
		if err != nil {
			t.Fatal(err)
		}
		own := c.run("first")
		change(t, c.s, spoil)
		for _, a := range []ask{save, search, {Action: "read", ID: id}, {Action: "forget", ID: id}} {
			if text, err := c.s.remember(t.Context(), t.Context(), own, c.s.turns["first"], a); err != memoryOver {
				t.Errorf("%s: %s %q %v", title, a.Action, text, err)
			}
		}
		change(t, c.s, func(now *state) { *now = *st })
	}
	// A test reads the memory and writes nothing there.
	change(t, c.s, func(st *state) {
		st.find("first").Tests = map[string]*test{onDev: {tested: tested{Environment: onDev, State: running}}}
	})
	c.must("first", search)
	for _, a := range []ask{save, {Action: "forget", ID: id}} {
		if _, err := c.does("first", a); err != testsRead {
			t.Error(a, err)
		}
	}
	for i := range maxKept {
		c.saves("second", agents.OfTask, fmt.Sprint("Fact number ", i), "")
	}
	if _, err := c.does("second", ask{Action: "save", Scope: agents.OfTask, Title: "One more"}); err != enough {
		t.Error(err)
	}
}

func TestTheConversationSaysWhatLaterTasksGetToKnow(t *testing.T) {
	c := office(t)
	id := c.saves("first", agents.OfProject, "Dev uses the sandbox", "")
	c.saves("first", agents.OfTask, "Refund 2048 fails", "")
	c.must("first", ask{Action: "save", ID: id, Title: "Dev uses the sandbox of the provider"})
	r := c.run("first")
	if got := words(*r); !slices.Equal(got, []string{"You: Begin", "Status: Remembered for Payments: Dev uses the sandbox of the provider"}) || !r.Messages[1].Note || r.Revision != 3 {
		t.Fatal(got, r.Revision)
	}
	line := func() forLater {
		t.Helper()
		v, err := c.window("run.items", map[string]any{"id": "first"})
		if err != nil {
			t.Fatal(err)
		}
		return *v.(map[string]any)["messages"].([]message)[1].Kept
	}
	if got := line(); got != (forLater{"pay", "Payments", id, "Dev uses the sandbox of the provider", false}) {
		t.Error(got)
	}
	if _, err := c.window("memory.drop", map[string]any{"project": "pay", "id": id}); err != nil {
		t.Fatal(err)
	}
	if got := line(); !got.Gone {
		t.Error(got)
	}
	if c.run("first").Messages[1].Kept.Gone {
		t.Error("stored what only the window has to know")
	}
	if _, err := c.window("memory.restore", map[string]any{"project": "pay", "id": id}); err != nil || line().Gone {
		t.Error(err, line())
	}
}

func TestAnAgentFindsWhatWasSaidInItsTask(t *testing.T) {
	c := office(t)
	at := time.Date(2026, 12, 27, 14, 5, 0, 0, time.UTC)
	change(t, c.s, func(st *state) {
		st.find("first").Messages = []message{
			{Role: "You", Text: "Three retries are enough. Then support has to look at the refund.", Time: at},
			{Role: "codex", Text: "I will stop after three.\n\n" + strings.Repeat("Nothing about it here. ", 60) + "\nThe provider answers 503 for four minutes.", Time: at},
			{Role: "Status", Text: "The retries were interrupted.", Time: at},
		}
		st.find("other").Messages = []message{{Role: "You", Text: "Four retries here.", Time: at}}
	})
	got := c.must("second", ask{Action: "search", Query: "how many retries are enough"})
	if !strings.Contains(got, `"text":""`) && !strings.Contains(got, "Three retries are enough.") || !strings.Contains(got, `"by":"developer","from":"another run of this task"`) ||
		strings.Contains(got, "Four retries") || strings.Contains(got, "interrupted") {
		t.Error(got)
	}
	if got := c.must("first", ask{Action: "search", Query: "provider 503 minutes"}); !strings.Contains(got, "for four minutes") || !strings.Contains(got, `"by":"codex","from":"this run"`) || len(got) > 3000 {
		t.Error(got)
	}
	if got := c.must("second", ask{Action: "search", Query: "retries", Scope: agents.OfProject}); !strings.Contains(got, "Nothing was found") {
		t.Error(got)
	}
	if got := c.must("loose", ask{Action: "search"}); got != "There are no entries yet." {
		t.Error(got)
	}
}

func TestASessionBeginsWithWhatFitsAndOtherRunsAddToIt(t *testing.T) {
	c := office(t)
	for i := range 50 {
		c.s.turns["other"].kept = 0
		c.saves("other", agents.OfProject, fmt.Sprintf("Fact number %d of the archive", i), "")
	}
	c.saves("other", agents.OfProject, "Webhooks are retried three times", "Then the refund waits for support.")
	st, _, err := c.s.read()
	if err != nil {
		t.Fatal(err)
	}
	text := c.s.recall(st, st.find("first"), "Retry failed refund webhooks. The provider answers 503.")
	fits, titles, _ := strings.Cut(text, "other entries by their titles:")
	if !strings.Contains(fits, "waits for support") || strings.Contains(fits, "archive") || strings.Count(titles, "of the archive") != maxTitles || !strings.Contains(titles, "(10 more)") {
		t.Error(text)
	}
	r := c.run("first")
	r.Recalled = time.Now()
	if got := c.s.news(r); got != "" {
		t.Error(got)
	}
	time.Sleep(time.Millisecond)
	c.saves("first", agents.OfTask, "My own note", "")
	c.saves("second", agents.OfTask, "The limit is in RetryPolicy", "")
	if got := c.s.news(r); !strings.Contains(got, "RetryPolicy") || strings.Contains(got, "My own note") {
		t.Error(got)
	}
}

func TestTheFirstMessageBringsTheMemoryAlong(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		change(d.T, d.s, func(st *state) {
			st.Projects = []Project{{ID: "pay", Name: "Payments", Folders: []string{"docs"}}}
			st.find("run").Project = "pay"
		})
		if _, err := d.s.Handle(d.Context(), "memory.put", []byte(`{"project":"pay","title":"The list of refunds has pages","text":"Fifty rows each."}`)); err != nil {
			d.Fatal(err)
		}
		if err := d.do("run.send", command{Text: "Shorten the list of refunds", DraftID: "run", DraftRevision: 3}); err != nil {
			d.Fatal(err)
		}
		req := d.begun()
		if !strings.Contains(req.Prompt, "Fifty rows each.") || req.Memory == nil {
			d.Fatal(req.Prompt)
		}
		if _, err := req.Memory(d.Context(), ask{Action: "save", Scope: agents.OfTask, Title: "Rows are cut in the store"}); err != nil {
			d.Fatal(err)
		}
		d.finish()
		if _, err := req.Memory(d.Context(), ask{Action: "search", Query: "rows"}); err != memoryOver {
			d.Fatal("the turn is over", err)
		}
		// The same session knows it all, apart from what others have noted since.
		if err := d.do("run.send", command{Text: "And the archive"}); err != nil {
			d.Fatal(err)
		}
		if req := d.begun(); strings.Contains(req.Prompt, "Fifty rows") || strings.Contains(req.Prompt, "Rows are cut") {
			d.Fatal(req.Prompt)
		}
		d.finish()
	})
}

func TestTheDeveloperLooksAfterAMemory(t *testing.T) {
	c := office(t)
	pay := map[string]any{"project": "pay"}
	with := func(base map[string]any, more ...any) map[string]any {
		input := map[string]any{}
		for k, v := range base {
			input[k] = v
		}
		for i := 0; i < len(more); i += 2 {
			input[more[i].(string)] = more[i+1]
		}
		return input
	}
	put := func(input map[string]any) (entryView, error) {
		v, err := c.window("memory.put", input)
		if err != nil {
			return entryView{}, err
		}
		return v.(entryView), nil
	}
	old := c.saves("first", agents.OfProject, "Dev uses the sandbox", strings.Repeat("Long text. ", 100))
	mine, err := put(with(pay, "title", " Receipts are sent\nby web ", "text", "See web/src/mail.", "words", []string{"email", "Email"}))
	if err != nil || mine.Title != "Receipts are sent by web" || mine.By != memory.Developer || len(mine.Words) != 1 {
		t.Fatal(mine, err)
	}
	if got := c.titles(pay); !slices.Equal(got, []string{"Receipts are sent by web", "Dev uses the sandbox"}) {
		t.Error(got)
	}
	if got := c.titles(with(pay, "query", "emails")); !slices.Equal(got, []string{"Receipts are sent by web"}) {
		t.Error(got)
	}
	v, _ := c.window("memory.list", with(pay, "query", "s"))
	if list := v.(map[string]any); list["total"] != 2 || list["found"] != 2 || !list["entries"].([]entryView)[1].More {
		t.Error("one letter searches nothing", list["found"])
	}
	if v, err := c.window("memory.read", with(pay, "id", old)); err != nil || len(v.(entryView).Text) != 1099 || v.(entryView).Source != "PAY-1" {
		t.Error(v, err)
	}
	for title, want := range map[string]struct {
		input map[string]any
		err   error
	}{
		"a secret":        {with(pay, "title", "Key", "text", "token=abc123def"), secretEntry},
		"a known fact":    {with(pay, "title", "receipts are sent by web"), knownEntry},
		"an older view":   {with(pay, "title", "Changed", "id", mine.ID, "revision", 7), stale},
		"a missing entry": {with(pay, "title", "Changed", "id", "nobody"), stale},
		"no title":        {with(pay, "title", ""), invalid},
		"no such project": {map[string]any{"project": "none", "title": "Lost"}, denied},
		"two places":      {with(pay, "run", "first", "title", "Lost"), denied},
		"another field":   {with(pay, "title", "Lost", "by", "codex"), invalid},
	} {
		if _, err := put(want.input); !errors.Is(err, want.err) {
			t.Error(title, err)
		}
	}
	// A deletion can be taken back, also to its place.
	if _, err := c.window("memory.drop", with(pay, "id", old)); err != nil || len(c.titles(pay)) != 1 {
		t.Fatal(err)
	}
	if _, err := c.window("memory.restore", with(pay, "id", old)); err != nil || !slices.Equal(c.titles(pay), []string{"Receipts are sent by web", "Dev uses the sandbox"}) {
		t.Error(err, c.titles(pay))
	}
	if _, err := c.window("memory.restore", with(pay, "id", old)); err != stale {
		t.Error("came back twice", err)
	}
	// What a task has found out can go on to its project.
	note := c.saves("first", agents.OfTask, "The retry limit is in RetryPolicy", "")
	if v, err := c.window("memory.keep", map[string]any{"run": "second", "id": note}); err != nil || v.(entryView).Project != "pay" || v.(entryView).Source != "PAY-1" || v.(entryView).By != "codex" {
		t.Error(v, err)
	}
	if got := append(c.titles(map[string]any{"run": "first"}), c.titles(pay)[0]); !slices.Equal(got, []string{"The retry limit is in RetryPolicy"}) {
		t.Error(got)
	}
}

func TestAMemoryEndsWithItsTaskOrProject(t *testing.T) {
	c := office(t)
	c.saves("first", agents.OfTask, "Refund 2048 fails", "")
	c.saves("first", agents.OfProject, "Dev uses the sandbox", "")
	c.saves("loose", agents.OfTask, "Only for this chat", "")
	c.s.turns = map[string]*turn{}
	records := func() (n int) {
		for _, name := range []string{taskBook("ticket/jira:1"), taskBook("run/loose"), projectBook("pay")} {
			var b memory.Book
			if rev, err := c.s.DB.Get(name, &b); err != nil || rev > 0 {
				n++
			}
		}
		return n
	}
	remove := func(id string) {
		t.Helper()
		change(t, c.s, func(st *state) { st.find(id).Status = "Stopped" })
		if _, err := c.window("run.delete", map[string]any{"id": id, "revision": c.run(id).Revision, "unsaved": true}); err != nil {
			t.Fatal(id, err)
		}
	}
	remove("first")
	remove("second")
	if records() != 3 {
		t.Error("the linked chat still needs the memory of the task")
	}
	remove("chat")
	remove("loose")
	if records() != 1 {
		t.Error(records())
	}
	if _, err := c.window("project.delete", map[string]any{"id": "pay", "revision": 0}); err != nil || records() != 0 {
		t.Error(records(), err)
	}
}
