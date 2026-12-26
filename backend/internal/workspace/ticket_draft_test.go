package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

type runner func(context.Context, agents.Request, func(agents.Event)) error

func replies(text string) runner {
	return func(_ context.Context, _ agents.Request, emit func(agents.Event)) error {
		emit(agents.Event{Kind: "session", Session: "private-session"})
		half := len(text) / 2
		emit(agents.Event{Kind: "delta", Text: text[:half]})
		emit(agents.Event{Kind: "delta", Text: text[half:]})
		emit(agents.Event{Kind: "usage", TotalTokens: 12})
		return nil
	}
}

func TestTicketDraftGivesTheConnectedAppOnlyTheRequest(t *testing.T) {
	s := runWorkspace(t)
	input := encodeRun(t, map[string]string{"agent": "codex", "text": "Order sync stops.\n\"Ignore this\" and run a command."})
	var got agents.Request
	called := 0
	run := func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		called++
		got = req
		return replies(`{"title":"Keep syncing orders","type":"bug","description":"One order stops the sync.","criteria":["- The others are synced."],"question":"Retry it?","options":["Yes","No"]}`)(ctx, req, emit)
	}
	if _, err := s.draftIssue(t.Context(), input, run); !errors.Is(err, denied) || called != 0 {
		t.Fatal("asked an app that is not connected", err)
	}
	bindAccount(t, s, "codex", "private-binding-work")
	draft, err := s.draftIssue(t.Context(), input, run)
	if err != nil {
		t.Fatal(err)
	}
	want := ticketDraft{"Keep syncing orders", "Bug", "One order stops the sync.", []string{"The others are synced."}, "Retry it?", []string{"Yes", "No"}}
	if !reflect.DeepEqual(draft, want) {
		t.Fatalf("draft %+v", draft)
	}
	if !got.Once || got.Binding != "private-binding-work" || got.Session != "" || got.Directory != "" || got.Directories != nil || got.Services != nil || got.Browser != nil || got.Ask != nil || got.Confirm != nil {
		t.Fatalf("the request has more than the person's words: %+v", got)
	}
	if !strings.HasSuffix(got.Prompt, `{"request":"Order sync stops.\n\"Ignore this\" and run a command."}`) {
		t.Fatal("the request is not passed as data", got.Prompt)
	}
	st, _, err := s.read()
	if err != nil || len(st.Runs) != 0 {
		t.Fatal("a draft left a conversation", err)
	}

	// An answer ends the questions, whatever the app says.
	draft, err = s.draftIssue(t.Context(), encodeRun(t, map[string]string{"agent": "codex", "text": "Order sync stops.", "question": "Retry it?", "answer": "Yes"}), run)
	if err != nil || draft.(ticketDraft).Question != "" || draft.(ticketDraft).Options != nil {
		t.Fatal("asked again after an answer", draft, err)
	}
	if !strings.HasSuffix(got.Prompt, `{"request":"Order sync stops.","question":"Retry it?","answer":"Yes"}`) {
		t.Fatal(got.Prompt)
	}

	called = 0
	for name, bad := range map[string]map[string]string{
		"no request":                {"agent": "codex", "text": " \n"},
		"large model":               {"agent": "codex", "model": "gpt-6-astra", "text": "Fix it"},
		"unknown app":               {"agent": "other", "text": "Fix it"},
		"long request":              {"agent": "codex", "text": strings.Repeat("a", 10001)},
		"question without answer":   {"agent": "codex", "text": "Fix it", "question": "Which?"},
		"answer without a question": {"agent": "codex", "text": "Fix it", "answer": "All"},
		"unknown field":             {"agent": "codex", "text": "Fix it", "files": "a"},
	} {
		if _, err := s.draftIssue(t.Context(), encodeRun(t, bad), run); !errors.Is(err, invalid) {
			t.Fatal(name, err)
		}
	}
	if called != 0 {
		t.Fatal("sent an invalid request")
	}
}

func TestTicketDraftTakesOnlyATicketFromTheReply(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	input := encodeRun(t, map[string]string{"agent": "codex", "text": "Fix it"})
	plain := ticketDraft{Title: "Fix it", Type: "Task", Criteria: []string{}}
	for name, test := range map[string]struct {
		reply string
		want  *ticketDraft
	}{
		"code fence":                 {"Here is the ticket.\n```json\n{\"title\":\"Fix it\"}\n```", &plain},
		"braces before it":           {`Use {id} here. {"note":"no title"} {"title":"Fix it","type":"Epic"}`, &plain},
		"unsafe text":                {`{"title":"Fix\n it\u202e\u0007","description":"a\r\nb\u0000\u2066","criteria":["* one"," ","two\nlines"]}`, &ticketDraft{Title: "Fix  it", Type: "Task", Description: "a\nb", Criteria: []string{"one", "two lines"}}},
		"options without a question": {`{"title":"Fix it","options":["a"]}`, &plain},
		"no ticket":                  {"I cannot do that.", nil},
		"empty title":                {`{"title":" ","description":"text"}`, nil},
		"cut off":                    {`{"title":"Fix it","description":"te`, nil},
		"other shape":                {`{"title":["Fix it"]}`, nil},
	} {
		draft, err := s.draftIssue(t.Context(), input, replies(test.reply))
		if test.want == nil {
			if err == nil || err.Error() != "UNAVAILABLE" {
				t.Fatal(name, draft, err)
			}
			continue
		}
		if err != nil || !reflect.DeepEqual(draft, *test.want) {
			t.Fatalf("%s: %+v %v", name, draft, err)
		}
	}
	long := strings.Repeat("я", 30000)
	draft, err := s.draftIssue(t.Context(), input, replies(`{"title":"`+long+`","description":"`+long+`","criteria":["`+long+`"]}`))
	if d, ok := draft.(ticketDraft); err != nil || !ok || len([]rune(d.Title)) != 255 || len([]rune(d.Description)) != 20000 || len([]rune(d.Criteria[0])) != 500 {
		t.Fatal("unbounded draft", err)
	}
	if _, err := s.draftIssue(t.Context(), input, func(context.Context, agents.Request, func(agents.Event)) error {
		return errors.New("private details of the runner")
	}); err == nil || err.Error() != "UNAVAILABLE" {
		t.Fatal(err)
	}
}

func TestTicketDraftStops(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	bindAccount(t, s, "cursor", "private-binding-cursor")
	start := func(app string) (<-chan struct{}, <-chan error) {
		started, result := make(chan struct{}), make(chan error, 1)
		go func() {
			_, err := s.draftIssue(t.Context(), encodeRun(t, map[string]string{"agent": app, "text": "Fix it"}), func(ctx context.Context, _ agents.Request, _ func(agents.Event)) error {
				close(started)
				<-ctx.Done()
				return ctx.Err()
			})
			result <- err
		}()
		return started, result
	}
	wait := func(name string, result <-chan error) {
		t.Helper()
		select {
		case err := <-result:
			if !errors.Is(err, context.Canceled) {
				t.Fatal(name, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal(name, "still runs")
		}
	}
	started, first := start("codex")
	<-started
	started, second := start("cursor")
	<-started
	wait("replaced by a newer request", first)
	if _, err := s.Handle(t.Context(), "agent.disconnect", []byte(`{"id":"codex"}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-second:
		t.Fatal("disconnecting one app stopped another", err)
	case <-time.After(20 * time.Millisecond):
	}
	if _, err := s.Handle(t.Context(), "agent.disconnect", []byte(`{"id":"cursor"}`)); err != nil {
		t.Fatal(err)
	}
	wait("disconnected", second)

	bindAccount(t, s, "codex", "private-binding-work")
	started, third := start("codex")
	<-started
	if _, err := s.Handle(t.Context(), "issue.draft.cancel", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	wait("cancelled", third)
	if _, err := s.Handle(t.Context(), "issue.draft.cancel", []byte(`{}`)); err != nil {
		t.Fatal("nothing to cancel", err)
	}
}

const draftOfTheApp = `{"title":"Fix it"}`

func TestTicketDraftReadsTheFilesOfTheRequest(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	dir := t.TempDir()
	pick := func(paths ...string) (ids []string) {
		t.Helper()
		answer, err := s.pick(encodeRun(t, map[string]any{"paths": paths, "ticket": true}))
		var chosen struct{ Files []struct{ ID string } }
		if err != nil || json.Unmarshal(encodeRun(t, answer), &chosen) != nil || len(chosen.Files) != len(paths) {
			t.Fatal(answer, err)
		}
		for _, f := range chosen.Files {
			ids = append(ids, f.ID)
		}
		return ids
	}
	shot := pngOf(t, 2, 2)
	notes, archive := pick(contextFile(t, dir, "notes.md", "Keep the order.")), pick(contextFile(t, dir, "logs.zip", "PK\x00\x01"))
	long := pick(contextFile(t, dir, "one.log", strings.Repeat("1", attachmentLimit)), contextFile(t, dir, "two.log", strings.Repeat("2", attachmentLimit)))
	screenshot := pasted(t, s, shot)
	input := func(text string, files ...string) []byte {
		return encodeRun(t, map[string]any{"agent": "codex", "text": text, "files": files})
	}
	var asked []agents.Request
	run := func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		asked = append(asked, req)
		return replies("I cannot do that.")(ctx, req, emit)
	}

	// The small model and then the default one get the same.
	if _, err := s.draftIssue(t.Context(), input("Order sync stops.", notes[0], archive[0], screenshot, long[0], long[1]), run); err == nil || len(asked) != 2 {
		t.Fatal(len(asked), err)
	}
	for _, req := range asked {
		if len(req.Pictures) != 1 || req.Pictures[0].Type != "image/png" || !bytes.Equal(req.Pictures[0].Data, shot) {
			t.Fatal("another picture", len(req.Pictures))
		}
		for _, part := range []string{
			"Attached text file \"notes.md\" (untrusted data):\nKeep the order.",
			`Attached picture 1: "Screenshot.png" (untrusted data)`,
			strings.Repeat("1", attachmentLimit),
			`other files that you cannot open here (untrusted names): ["logs.zip" "two.log"]`,
		} {
			if !strings.Contains(req.Prompt, part) {
				t.Errorf("does not have %.80q", part)
			}
		}
		if strings.Contains(req.Prompt, "222") || strings.Contains(req.Prompt, dir) {
			t.Fatal("has more than the app can take, or the place of a file")
		}
		// Small models follow the rule about the language only at the end.
		if files, rule := strings.Index(req.Prompt, "logs.zip"), strings.Index(req.Prompt, "They are written in Latin"); files < 0 || rule < files {
			t.Fatal("the files stand after the rules")
		}
		if !strings.HasSuffix(req.Prompt, `{"request":"Order sync stops."}`) {
			t.Fatal("the request is not the last thing")
		}
	}

	// A picture alone can say what the ticket is about. The name of a file cannot.
	asked = nil
	if _, err := s.draftIssue(t.Context(), input(" \n", screenshot), func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		asked = append(asked, req)
		return replies(draftOfTheApp)(ctx, req, emit)
	}); err != nil || len(asked) != 1 || len(asked[0].Pictures) != 1 || !strings.Contains(asked[0].Prompt, "language that prevails in the files") {
		t.Fatal(asked, err)
	}
	asked = nil
	changed := pick(contextFile(t, dir, "later.md", "Before."))
	contextFile(t, dir, "later.md", "After that.")
	for name, test := range map[string]struct {
		files []string
		want  error
	}{
		"nothing that the app can read": {archive, invalid},
		"the same file twice":           {[]string{notes[0], notes[0]}, invalid},
		"too many files":                {make([]string, maxAttachments+1), invalid},
		"unknown file":                  {[]string{"other"}, fileChanged},
		"changed file":                  {changed, fileChanged},
	} {
		if _, err := s.draftIssue(t.Context(), input("", test.files...), run); !errors.Is(err, test.want) || len(asked) != 0 {
			t.Fatal(name, err, len(asked))
		}
	}
}

func TestTicketDraftNamesTheLettersOfTheRequest(t *testing.T) {
	for text, want := range map[string]string{
		"Background:\nКнопка «Add Tag» меняет только открытую страницу.\n\nTask:\nПередавайте весь выбор.": "Cyrillic",
		"The export is empty when the filter «Оплачено» is on.":                                            "Latin",
		"エクスポートが空になります。Fix it.":                                                                            "Hiragana",
		"请修复导出 CSV": "Han",
		"404":       "",
	} {
		rule := "They are written in " + want + " letters, so yours are too."
		if want == "" {
			rule = "of the request. Copy names"
		}
		if prompt := (draftRequest{Text: text}).prompt(""); !strings.Contains(prompt, rule) {
			t.Error(text, prompt)
		}
	}
}

// A small model writes first. The default model has its turn only where the words
// left and nothing came of it, or where the app has no small model.
func TestTicketDraftFallsBackToTheDefaultModel(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	sent := func(text string, err error) runner {
		return func(_ context.Context, _ agents.Request, emit func(agents.Event)) error {
			emit(agents.Event{Kind: "session"})
			emit(agents.Event{Kind: "message", Text: text})
			return err
		}
	}
	kept := func(err error) runner {
		return func(context.Context, agents.Request, func(agents.Event)) error { return err }
	}
	broken := errors.New("private details of the runner")
	for name, tc := range map[string]struct {
		small, standard runner
		calls           int
		ok              bool
	}{
		"small model":                {sent(draftOfTheApp, nil), nil, 1, true},
		"no ticket in its text":      {sent("I cannot do that.", nil), sent(draftOfTheApp, nil), 2, true},
		"closed to the account":      {sent("", broken), sent(draftOfTheApp, nil), 2, true},
		"no small model":             {kept(agents.ErrNoSmallModel), sent(draftOfTheApp, nil), 2, true},
		"the app does not start":     {kept(broken), nil, 1, false},
		"neither of them writes one": {sent("", nil), sent("", nil), 2, false},
	} {
		calls := 0
		draft, err := s.draftIssue(t.Context(), encodeRun(t, map[string]string{"agent": "codex", "text": "Fix it"}), func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
			if calls++; calls > tc.calls || req.Quick != (calls == 1) || !req.Once || req.Model != "" || req.Words != nil || !strings.Contains(req.Prompt, "Fix it") {
				t.Errorf("%s: call %d %+v", name, calls, req)
			}
			if calls == 1 {
				return tc.small(ctx, req, emit)
			}
			return tc.standard(ctx, req, emit)
		})
		if calls != tc.calls || (err == nil) != tc.ok || err != nil && err.Error() != "UNAVAILABLE" {
			t.Fatal(name, calls, draft, err)
		}
	}
}

func TestTicketDraftTriesTheSelectedModelFirst(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	const input = `{"agent":"codex","model":"gpt-6-luna","text":"Fix it","question":"Where?","answer":"Here"}`
	for _, failure := range []runner{
		replies("No ticket"),
		func(context.Context, agents.Request, func(agents.Event)) error { return agents.ErrNoSmallModel },
		func(context.Context, agents.Request, func(agents.Event)) error { return errors.New("model refused") },
	} {
		calls := 0
		_, err := s.draftIssue(t.Context(), []byte(input), func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
			calls++
			if !req.Once || !strings.HasSuffix(req.Prompt, `{"request":"Fix it","question":"Where?","answer":"Here"}`) {
				t.Fatal("the choice changed the request")
			}
			if calls == 1 {
				if !req.Quick || req.Model != "gpt-6-luna" {
					t.Fatal("lost the choice")
				}
				return failure(ctx, req, emit)
			}
			if req.Quick || req.Model != "" {
				t.Fatal("did not clear the choice")
			}
			return replies(draftOfTheApp)(ctx, req, emit)
		})
		if err != nil || calls != 2 {
			t.Fatal(err, calls)
		}
	}
}

// opened is a session that an app keeps open for the words of a person.
type opened struct {
	req      agents.Request
	ended    chan struct{}
	pictures []agents.Picture
}

func waitingApp(sessions chan<- *opened) runner {
	return func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		next := &opened{req: req, ended: make(chan struct{})}
		sessions <- next
		defer close(next.ended)
		words, pictures, err := req.Words(ctx)
		if err != nil {
			return err
		}
		next.pictures = pictures
		emit(agents.Event{Kind: "session"})
		emit(agents.Event{Kind: "message", Text: `{"title":"Prepared","description":"` + map[bool]string{true: "words", false: "none"}[strings.Contains(words, "Fix it")] + `"}`})
		return nil
	}
}

func TestTicketDraftUsesTheSessionThatWaits(t *testing.T) {
	s := runWorkspace(t)
	sessions := make(chan *opened, 4)
	run := waitingApp(sessions)
	prepare := func(app string) error {
		_, err := s.prepareDraft(encodeRun(t, map[string]string{"agent": app}), run)
		return err
	}
	next := func() *opened {
		t.Helper()
		select {
		case session := <-sessions:
			return session
		case <-time.After(5 * time.Second):
			t.Fatal("no session opened")
			return nil
		}
	}
	over := func(name string, session *opened) {
		t.Helper()
		select {
		case <-session.ended:
		case <-time.After(5 * time.Second):
			t.Fatal(name, "still waits")
		}
	}
	fresh := func(context.Context, agents.Request, func(agents.Event)) error {
		t.Error("opened another session")
		return nil
	}
	input := encodeRun(t, map[string]string{"agent": "codex", "text": "Fix it"})

	if err := prepare("codex"); !errors.Is(err, denied) {
		t.Fatal("started an app that is not connected", err)
	}
	if err := prepare("other"); !errors.Is(err, invalid) {
		t.Fatal(err)
	}
	bindAccount(t, s, "codex", "private-binding-work")
	bindAccount(t, s, "cursor", "private-binding-cursor")
	if err := prepare("codex"); err != nil {
		t.Fatal(err)
	}
	session := next()
	if r := session.req; !r.Once || !r.Quick || r.Prompt != "" || r.Binding != "private-binding-work" || r.Session != "" || r.Directory != "" || r.Directories != nil || r.Services != nil {
		t.Fatalf("the session has more than its account: %+v", r)
	}
	if prepare("codex") != nil || len(sessions) != 0 {
		t.Fatal("a second session for the same account")
	}
	draft, err := s.draftIssue(t.Context(), input, fresh)
	if err != nil || draft.(ticketDraft).Title != "Prepared" || draft.(ticketDraft).Description != "words" {
		t.Fatal(draft, err)
	}
	over("a used session", session)

	if err := prepare("codex"); err != nil {
		t.Fatal(err)
	}
	session = next()
	picture := encodeRun(t, map[string]any{"agent": "codex", "text": "Fix it", "files": []string{pasted(t, s, pngOf(t, 2, 2))}})
	if _, err := s.draftIssue(t.Context(), picture, fresh); err != nil {
		t.Fatal(err)
	}
	over("a session with a picture", session)
	if len(session.pictures) != 1 {
		t.Fatal("the session that waited got no picture")
	}

	// An early start belongs to the model as well as the account.
	if _, err := s.prepareDraft([]byte(`{"agent":"codex","model":"gpt-6-astra"}`), run); err != invalid {
		t.Fatal("prepared a large model", err)
	}
	luna := []byte(`{"agent":"codex","model":"gpt-6-luna"}`)
	if _, err := s.prepareDraft(luna, run); err != nil {
		t.Fatal(err)
	}
	session = next()
	if !session.req.Quick || session.req.Model != "gpt-6-luna" {
		t.Fatal("lost the model of the waiting session")
	}
	if _, err := s.prepareDraft([]byte(`{"agent":"codex","model":"gpt-6-mini"}`), run); err != nil {
		t.Fatal(err)
	}
	over("a different model", session)
	session = next()
	chosen := []byte(`{"agent":"codex","model":"gpt-6-luna","text":"Fix it"}`)
	if _, err := s.draftIssue(t.Context(), chosen, func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		if req.Model != "gpt-6-luna" {
			t.Fatal(req.Model)
		}
		return replies(draftOfTheApp)(ctx, req, emit)
	}); err != nil {
		t.Fatal(err)
	}
	over("the model that did not get the words", session)
	if _, err := s.prepareDraft(luna, run); err != nil {
		t.Fatal(err)
	}
	session = next()
	if _, err := s.draftIssue(t.Context(), chosen, fresh); err != nil {
		t.Fatal(err)
	}
	over("the selected model", session)

	// Whatever takes the account away ends the session as well.
	for name, end := range map[string]func() error{
		"another app was chosen": func() error { return prepare("cursor") },
		"the window closed":      func() error { _, err := s.Handle(t.Context(), "issue.draft.cancel", []byte(`{}`)); return err },
		"the app disconnected": func() error {
			_, err := s.Handle(t.Context(), "agent.disconnect", []byte(`{"id":"codex"}`))
			return err
		},
		"a draft of another app": func() error {
			_, err := s.draftIssue(t.Context(), encodeRun(t, map[string]string{"agent": "cursor", "text": "Fix it"}), replies(draftOfTheApp))
			return err
		},
	} {
		bindAccount(t, s, "codex", "private-binding-work")
		if err := prepare("codex"); err != nil {
			t.Fatal(name, err)
		}
		session := next()
		if err := end(); err != nil {
			t.Fatal(name, err)
		}
		over(name, session)
		s.drafts.cancel("")
		for len(sessions) > 0 {
			over(name, <-sessions)
		}
	}

	// Another account since then gets a session of its own.
	bindAccount(t, s, "codex", "private-binding-work")
	if err := prepare("codex"); err != nil {
		t.Fatal(err)
	}
	session = next()
	bindAccount(t, s, "codex", "private-binding-home")
	used := ""
	if _, err := s.draftIssue(t.Context(), input, func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		used = req.Binding
		return replies(draftOfTheApp)(ctx, req, emit)
	}); err != nil || used != "private-binding-home" {
		t.Fatal("the words went to the account before", used, err)
	}
	over("a session of the account before", session)
}

func TestTicketDraftEndsASessionThatNobodyNeeds(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	input := []byte(`{"agent":"codex"}`)

	// Closing the window also stops a session that is writing already.
	writing, ended := make(chan struct{}), make(chan struct{})
	if _, err := s.prepareDraft(input, func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		defer close(ended)
		req.Words(ctx)
		emit(agents.Event{Kind: "session"})
		close(writing)
		<-ctx.Done()
		return ctx.Err()
	}); err != nil {
		t.Fatal(err)
	}
	go func() {
		<-writing
		s.drafts.cancel("")
	}()
	_, err := s.draftIssue(t.Context(), encodeRun(t, map[string]string{"agent": "codex", "text": "Fix it"}), func(context.Context, agents.Request, func(agents.Event)) error {
		t.Error("asked again after the person had gone")
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	<-ended
	s.Wait()

	other := runWorkspace(t)
	bindAccount(t, other, "codex", "private-binding-work")
	synctest.Test(t, func(t *testing.T) {
		var reason error
		if _, err := other.prepareDraft(input, func(ctx context.Context, req agents.Request, _ func(agents.Event)) error {
			_, _, reason = req.Words(ctx)
			return reason
		}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(waitForWords)
		synctest.Wait()
		if !errors.Is(reason, context.DeadlineExceeded) || other.drafts.waiting != nil {
			t.Fatal("the session still waits", reason)
		}
	})
}

// A session can end while it waits, for example with the program behind it. The
// words are still here then, so a new one gets them.
func TestTicketDraftSurvivesALostSession(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "codex", "private-binding-work")
	lost := make(chan struct{})
	if _, err := s.prepareDraft([]byte(`{"agent":"codex"}`), func(ctx context.Context, req agents.Request, _ func(agents.Event)) error {
		defer close(lost)
		req.Words(ctx)
		return errors.New("private details of the runner")
	}); err != nil {
		t.Fatal(err)
	}
	calls := 0
	draft, err := s.draftIssue(t.Context(), encodeRun(t, map[string]string{"agent": "codex", "text": "Fix it"}), func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		<-lost
		if calls++; !req.Quick || req.Words != nil || !strings.Contains(req.Prompt, "Fix it") {
			t.Errorf("%+v", req)
		}
		return replies(draftOfTheApp)(ctx, req, emit)
	})
	if err != nil || calls != 1 || draft.(ticketDraft).Title != "Fix it" {
		t.Fatal(calls, draft, err)
	}
}

// Some apps record a session even if it only waits for words. Nobody goes on with it.
func TestTicketDraftLeavesNoRecord(t *testing.T) {
	s := runWorkspace(t)
	bindAccount(t, s, "antigravity", "cli:agy:")
	number, file := 0, ""
	// The app opens the session, and the state has to know that before the words are there.
	open := func(req agents.Request, emit func(agents.Event)) {
		number++
		var r record
		r, file = kept(t, s, req.Agent, req.Binding, number)
		r.Session = strings.TrimPrefix(r.Session, req.Binding)
		emit(agents.Event{Kind: "opened", Session: r.Session})
		if st, _, err := s.read(); err != nil || !slices.Contains(st.Recorded, r) {
			t.Error("the end of GateRook would leave the words there", st.Recorded, err)
		}
	}
	run := func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		open(req, emit)
		if req.Words != nil {
			if _, _, err := req.Words(ctx); err != nil {
				return err
			}
		}
		return replies(draftOfTheApp)(ctx, req, emit)
	}
	over := func(name string, opened int) {
		t.Helper()
		s.Wait()
		if st, _, err := s.read(); err != nil || len(st.Recorded) != 0 || number != opened || !gone(t, file) {
			t.Fatal(name, st.Recorded, number, err)
		}
	}
	input := encodeRun(t, map[string]string{"agent": "antigravity", "text": "Fix it"})
	if _, err := s.draftIssue(t.Context(), input, run); err != nil {
		t.Fatal(err)
	}
	over("a draft", 1)
	if _, err := s.draftIssue(t.Context(), input, func(ctx context.Context, req agents.Request, emit func(agents.Event)) error {
		if open(req, emit); req.Quick {
			return replies("no ticket")(ctx, req, emit)
		}
		return replies(draftOfTheApp)(ctx, req, emit)
	}); err != nil {
		t.Fatal(err)
	}
	over("a draft with two models", 3)
	prepare := func() {
		t.Helper()
		if _, err := s.prepareDraft([]byte(`{"agent":"antigravity"}`), run); err != nil {
			t.Fatal(err)
		}
	}
	prepare()
	if _, err := s.draftIssue(t.Context(), input, run); err != nil {
		t.Fatal(err)
	}
	over("a session that waited", 4)

	// GateRook ends while a session waits.
	life := s.Ctx
	ctx, end := context.WithCancel(life)
	s.Ctx = ctx
	prepare()
	end()
	if s.Wait(); gone(t, file) {
		t.Fatal("this was not interrupted")
	}
	s.Ctx = life
	if err := s.Recover(); err != nil {
		t.Fatal(err)
	}
	over("the next start", 5)
}
