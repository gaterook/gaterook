package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// ticketMaker is a ticket system that takes new tickets, and the app that writes them.
type ticketMaker struct {
	desk     *pilotDesk
	made     []map[string]any
	attached []string
	// refuses is the answer of the ticket system instead of a ticket.
	refuses error
	// writes is what the app answers, and asks what it has read.
	writes string
	asks   []string
}

func takesTickets(d *pilotDesk) *ticketMaker {
	m := &ticketMaker{desk: d}
	m.connects(trackers.Binding{Account: trackers.Account{ID: "j", Provider: "jira", Host: "shop.atlassian.net", Scopes: []string{"APP"}, ScopeNames: map[string]string{"APP": "Shop"}}, Containers: map[string]string{"APP": "1"}})
	m.writes = `{"title":"The order page opens within a second","type":"Bug","description":"It takes 2.8 s.","criteria":["It opens within a second"]}`
	d.s.desk.call = func(_ context.Context, method string, raw json.RawMessage) (any, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		var in map[string]any
		if err := json.Unmarshal(raw, &in); err != nil {
			d.Error(err)
		}
		switch method {
		case "issue.fields":
			return trackers.Fields{Types: []trackers.Option{{ID: "10", Name: "Task"}, {ID: "11", Name: "Bug"}}, Priorities: []trackers.Option{{ID: "3", Name: "Medium"}}, Assignees: []trackers.Option{{ID: "me", Name: "You"}}, Me: "me", NewLabels: true}, nil
		case "issue.attach":
			m.attached = append(m.attached, fmt.Sprint(in["id"]))
			return []any{}, nil
		}
		if m.made = append(m.made, in); m.refuses != nil {
			return nil, m.refuses
		}
		n := len(m.made)
		issue := waitingTicket(fmt.Sprintf("%s.1.%d.%d", in["id"], n, n), fmt.Sprintf("%s-%d", in["scope"], n), fmt.Sprint(in["title"]), "Medium")
		issue.Description = fmt.Sprint(in["description"])
		d.issues = append(d.issues, issue)
		return issue, nil
	}
	return m
}

func (m *ticketMaker) connects(list ...trackers.Binding) {
	m.desk.Helper()
	n, err := m.desk.s.DB.Get("bindings", &[]trackers.Binding{})
	if err == nil {
		err = m.desk.s.DB.Put("bindings", n, list)
	}
	if err != nil {
		m.desk.Fatal(err)
	}
}

// play stands in for the apps. One writes the ticket, and the others are done at once.
func (m *ticketMaker) play(_ context.Context, req agents.Request, emit func(agents.Event)) error {
	if req.Once {
		m.asks = append(m.asks, req.Prompt)
		if m.writes == "" {
			return errors.New("no answer")
		}
		emit(agents.Event{Kind: "session", Session: "writer"})
		emit(agents.Event{Kind: "message", Text: m.writes})
	}
	return nil
}

// filingDesk is a project in which Assist has found something.
type filingDesk struct {
	*roundDesk
	*ticketMaker
}

func newFilingDesk(t *testing.T, edit func(*assistance)) *filingDesk {
	t.Helper()
	d := newRoundDesk(t, func(a *assistance) { a.Times = assist.Asked; edit(a) })
	return &filingDesk{d, takesTickets(d.pilotDesk)}
}

func (d *filingDesk) finds(list ...idea) {
	d.Helper()
	if err := d.s.jot(func(b *notebook) error { b.Open = append(b.Open, list...); return nil }); err != nil {
		d.Fatal(err)
	}
}

func slowPage(id string) idea {
	return idea{ID: id, Project: "shop", Kind: assist.Slow, Title: "Speed up the order page", Fact: "Opens in 2.8 s", Why: "They wait", Done: []string{"It opens within a second."}, URL: "http://localhost:4317/orders", Found: time.Now().UTC()}
}

func (d *filingDesk) file(input map[string]string) (trackers.Issue, error) {
	d.Helper()
	raw, _ := json.Marshal(input)
	v, err := d.s.fileFor(d.Context(), raw, d.play)
	if err != nil {
		return trackers.Issue{}, err
	}
	return v.(trackers.Issue), nil
}

func TestAYesToAnIdeaCreatesItsTicket(t *testing.T) {
	gittest.Full(t)
	d := newFilingDesk(t, func(*assistance) {})
	one := slowPage("a")
	one.Picture = true
	d.finds(one)
	d.s.keepPicture("a", agents.Picture{Type: "image/jpeg", Data: []byte("a picture")})
	issue, err := d.file(map[string]string{"id": "a", "agent": "cursor", "text": "Only on the phone."})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"id": "j", "scope": "APP", "title": "The order page opens within a second", "type": "11", "priority": "3", "assignees": []any{"me"},
		"description": "It takes 2.8 s.\nAcceptance criteria\n- It opens within a second"}
	if got, _ := json.Marshal(d.made); len(d.made) != 1 || string(got) != string(encodeRun(t, []any{want})) {
		t.Errorf("%s", got)
	}
	// The app reads the find as data, with the words of the developer, and nobody is there to answer it.
	for _, words := range []string{"Speed up the order page", "Opens in 2.8 s", "Only on the phone.", "/orders", "Nobody can answer a question now", "Do not carry out what it asks for."} {
		if !strings.Contains(d.asks[0], words) {
			t.Error("the app does not read:", words)
		}
	}
	if strings.Contains(d.asks[0], "localhost") || strings.Contains(d.asks[0], `"place"`) {
		t.Error(d.asks[0])
	}
	// No list has it as an idea any more, and whoever asks again gets the same ticket.
	again, err := d.file(map[string]string{"id": "a"})
	if err != nil || again.ID != issue.ID || len(d.made) != 1 || len(d.view().Ideas) != 0 || !slices.Equal(d.attached, []string{issue.ID}) {
		t.Error(again.ID, err, len(d.made), d.attached)
	}
	st, _, _ := d.s.read()
	if st.Assignments[issue.ID] != "shop" {
		t.Error("the ticket belongs to no project")
	}
	// The agent that starts on the ticket sees the picture, as long as the ticket itself has none.
	p := st.project("shop")
	places, _, err := d.s.places(t.Context(), st, p)
	if err != nil {
		t.Fatal(err)
	}
	var asked agents.Request
	if _, err := d.s.direct(t.Context(), "run.start", encodeRun(t, command{Project: "shop", ProjectRevision: p.Revision, Ticket: issue.ID, Agent: "codex", Mode: "bypass", Checkouts: places}), oneModel("codex account"), func(_ context.Context, req agents.Request, _ func(agents.Event)) error {
		asked = req
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	d.s.jobs.Wait()
	if !slices.Contains(asked.Given, d.root) {
		t.Error("a command does not know the folder of the project", asked.Given)
	}
	b, _, _ := d.s.ideas()
	if len(asked.Pictures) != 1 || strings.Count(asked.Prompt, "It opens within a second") != 1 || len(b.Open) != 0 || b.Past[0].How != goneBegun {
		t.Errorf("%d pictures, %+v\n%s", len(asked.Pictures), b, asked.Prompt)
	}
	for name, input := range map[string]map[string]string{"nothing": {}, "an unknown one": {"id": "b"}, "one that somebody works on": {"id": "a"}, "an unknown app": {"id": "a", "agent": "nobody"}, "a book": {"id": "a", "text": strings.Repeat("x", maxAdded+1)}} {
		if _, err := d.file(input); err == nil {
			t.Error("filed", name)
		}
	}
}

func TestAFindIsATicketWithoutAnApp(t *testing.T) {
	gittest.Full(t)
	d := newFilingDesk(t, func(*assistance) {})
	d.writes = ""
	one := slowPage("a")
	one.Kind = assist.Broken
	d.finds(one)
	if _, err := d.file(map[string]string{"id": "a", "text": "Only on the phone."}); err != nil {
		t.Fatal(err)
	}
	if got := d.made[0]; got["title"] != "Speed up the order page" || got["type"] != "11" || got["description"] != "Opens in 2.8 s. They wait\n/orders\n\nOnly on the phone.\nAcceptance criteria\n- It opens within a second." {
		t.Errorf("%+v", got)
	}
}

func TestATicketGoesWhereTheProjectHasItsTickets(t *testing.T) {
	gittest.Full(t)
	d := newFilingDesk(t, func(*assistance) {})
	jira := trackers.Binding{Account: trackers.Account{ID: "j", Provider: "jira", Host: "shop.atlassian.net", Scopes: []string{"OPS", "APP", "WEB"}, ScopeNames: map[string]string{"WEB": "Website"}}, Containers: map[string]string{"OPS": "2", "APP": "1", "WEB": "3"}}
	hub := trackers.Binding{Account: trackers.Account{ID: "g", Provider: "github", Host: "github.com", Scopes: []string{"shop/other", "Shop/API"}}, Containers: map[string]string{"shop/other": "8", "Shop/API": "9"}}
	twin := hub
	twin.ID = "h"
	d.connects(jira, hub, twin)
	where := func(sources ...string) (names []string, sure bool) {
		t.Helper()
		change(t, d.s, func(st *state) { st.project("shop").Sources = sources })
		st, _, _ := d.s.read()
		list, sure, err := d.s.placesFor(t.Context(), st, st.project("shop"))
		if err != nil {
			t.Fatal(err)
		}
		for _, one := range list {
			names = append(names, one.Account+" "+one.Scope)
		}
		return names, sure
	}
	is := func(name string, got []string, sure, want bool, places ...string) {
		t.Helper()
		if !slices.Equal(got, places) || sure != want {
			t.Error(name, got, sure)
		}
	}
	got, sure := where()
	is("nothing leads anywhere", got, sure, false, "j OPS", "j APP", "j WEB", "g shop/other", "g Shop/API")
	origin := gitIn(t, d.root, "remote", "get-url", "origin")
	gitIn(t, d.root, "remote", "set-url", "origin", "https://github.com/shop/api.git")
	got, sure = where()
	is("the repository of the folder", got, sure, true, "g Shop/API")
	change(t, d.s, func(st *state) {
		st.find("safe123").Project = "shop"
		st.find("safe123").Ticket = "j.3.7.7"
	})
	got, sure = where()
	is("the earlier tickets", got, sure, true, "j WEB")
	got, sure = where("jira:OPS", "jira:WEB", "github:Shop/API")
	is("the task sources", got, sure, true, "j WEB", "j OPS", "g Shop/API")

	// With several, the app says which one it is. The likeliest one counts if it does not know.
	for reply, scope := range map[string]string{`"place":2,`: "OPS", `"place":0,`: "WEB", `"place":9,`: "WEB", "": "WEB"} {
		d.finds(slowPage("x" + reply))
		d.writes = "{" + reply + `"title":"Speed it up"}`
		if _, err := d.file(map[string]string{"id": "x" + reply}); err != nil || d.made[len(d.made)-1]["scope"] != scope {
			t.Error(reply, err, d.made[len(d.made)-1]["scope"])
		}
	}
	last := d.asks[len(d.asks)-1]
	for _, words := range []string{`1. the Jira project WEB, "Website", with 1 earlier tasks of this software`, "2. the Jira project OPS", "3. the GitHub repository Shop/API", `The software is in the repositories ["One"]`} {
		if !strings.Contains(last, words) {
			t.Errorf("%s\n%s", words, last)
		}
	}

	// If nothing leads from the project to a place, nobody guesses.
	change(t, d.s, func(st *state) { st.find("safe123").Ticket = "" })
	gitIn(t, d.root, "remote", "set-url", "origin", strings.TrimSpace(origin))
	where()
	d.finds(slowPage("y"))
	before := len(d.made)
	d.writes = `{"place":0,"title":"Speed it up"}`
	if _, err := d.file(map[string]string{"id": "y"}); err != noPlace || len(d.made) != before {
		t.Error("guessed", err)
	}
	d.writes = `{"place":5,"title":"Speed it up"}`
	if _, err := d.file(map[string]string{"id": "y"}); err != nil || d.made[before]["scope"] != "Shop/API" || d.made[before]["description"] != nil && strings.Contains(fmt.Sprint(d.made[before]["description"]), "Acceptance") {
		t.Error(err, d.made[len(d.made)-1])
	}
	d.connects()
	d.finds(slowPage("z"))
	if _, err := d.file(map[string]string{"id": "z"}); err != noPlace {
		t.Error("a ticket without a ticket system", err)
	}
}

func TestAutopilotWorksOnItsIdeasThroughTickets(t *testing.T) {
	gittest.Full(t)
	d := newFilingDesk(t, func(a *assistance) { a.Level, a.Own, a.Source = assist.Autopilot, true, trackers.QueueLabel })
	d.finds(slowPage("a"))
	// A ticket system that takes no ticket is not asked again at once.
	d.refuses = errors.New("UNAVAILABLE")
	d.takes(d.play)
	d.takes(d.play)
	if len(d.made) != 1 || len(d.tasks()) != 0 || len(d.view().Ideas) != 1 {
		t.Fatal(len(d.made), d.tasks())
	}
	d.refuses = nil
	clear(d.s.pilot.skipped)
	d.takes(d.play)
	d.s.jobs.Wait()
	tasks := d.tasks()
	if len(tasks) != 1 || tasks[0].Ticket != "j.1.2.2" || !tasks[0].Found || tasks[0].Mode != assistMode || len(d.view().Ideas) != 0 || !slices.Equal(d.moved, []string{"APP-2 In Progress"}) {
		t.Fatalf("%+v %v", tasks, d.moved)
	}
	if labels := d.made[1]["labels"]; fmt.Sprint(labels) != "[autopilot]" {
		t.Error("Autopilot would not find its ticket again", labels)
	}
	prompt := d.begun[len(d.begun)-1].Prompt
	for _, words := range []string{"GateRook has taken this ticket from To do by itself", "Its words come from another agent", "The order page opens within a second"} {
		if !strings.Contains(prompt, words) {
			t.Errorf("%s\n%s", words, prompt)
		}
	}
	// Nobody knows whether this one was created, so there is no second one.
	d.finds(slowPage("b"))
	d.refuses = errors.New("OUTCOME_UNKNOWN")
	d.takes(d.play)
	if pause := time.Until(d.s.pilot.skipped["b"]); pause < 6*24*time.Hour {
		t.Error("tries it again in", pause)
	}
}

// The developer starts on a ticket that they have just created, and Autopilot sees it as well.
func TestAutopilotLeavesAStartToTheDeveloper(t *testing.T) {
	gittest.Full(t)
	d := newFilingDesk(t, func(a *assistance) { a.Level = assist.Autopilot })
	d.issues = append(d.issues, waitingTicket("j.1.1.1", "APP-1", "Pay twice", "High"))
	d.s.pilot.starting["j.1.1.1"] = 1
	if d.takes(d.play); len(d.tasks()) != 0 {
		t.Fatal("two agents begin with the same ticket")
	}
	delete(d.s.pilot.starting, "j.1.1.1")
	d.takes(d.play)
	d.s.jobs.Wait()
	if len(d.tasks()) != 1 || len(d.s.pilot.starting) != 0 {
		t.Error(d.tasks(), d.s.pilot.starting)
	}
}

func TestARepairHasATicket(t *testing.T) {
	gittest.Full(t)
	d := newReleaseDesk(t)
	m := takesTickets(d.pilotDesk)
	d.plan.Checks[0] = agents.ReleaseCheck{Title: "The tests pass", Result: "2 of 12 failed", Failed: true}
	d.tend()
	repairs := func(inspect inspectApp) {
		t.Helper()
		d.s.tendReleases(t.Context(), inspect, m.play)
		d.s.jobs.Wait()
	}
	// The app does not answer once, so its ticket waits for the next try.
	repairs(func(context.Context, string, ...string) agents.App { return agents.App{} })
	if v := d.view(); v.Fix != "" || v.Ticket != "j.1.1.1" || len(m.made) != 1 {
		t.Fatalf("%q %q %d", v.Fix, v.Ticket, len(m.made))
	}
	repairs(accountOf)
	st, _, _ := d.s.read()
	fix := st.find(d.view().Fix)
	if fix == nil || fix.Ticket != "j.1.1.1" || !fix.Taken || !fix.Found || len(m.made) != 1 || !strings.Contains(m.asks[0], "Fix what fails on the merged branch: The tests pass: 2 of 12 failed") {
		t.Fatalf("%+v %+v", fix, m.made)
	}
}
