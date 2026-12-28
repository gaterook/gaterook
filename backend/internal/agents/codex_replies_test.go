package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	// What Codex 0.173 sends when its model calls request_user_input_async.
	codexOpenQuestions = `{"method":"item/completed","params":{"threadId":"main","turnId":"m","item":{"type":"agentMessage","id":"ask","text":"Which color?\n- Red\n- Blue\n\nWhat name?","phase":"final_answer","delivery":"async","questions":[{"title":"Which color?","options":["Red","Blue"]},{"title":"What name?","options":null}]}}}`
	codexSleep         = `{"method":"item/%s","params":{"threadId":"main","turnId":"m","item":{"type":"sleep","id":"nap","durationMs":43200000}}}`
	codexDone          = `{"method":"turn/completed","params":{"threadId":"main","turn":{"id":%q,"status":"completed"}}}`
)

func codexAsking(t *testing.T, log *report, req Request) (*wire, chan error) {
	w, lines := newWire(t)
	turn := make(chan error, 1)
	go func() {
		turn <- (&session{in: w, out: lines, cancel: w.hangUp}).stream(t.Context(), req, nil, "main", "m", log.emit)
	}()
	return w, turn
}

// steers waits until GateRook puts words into the turn, and returns the ID to answer with.
func (w *wire) steers(turn, text string, pictures ...string) string {
	w.t.Helper()
	select {
	case line := <-w.sent:
		var f struct {
			ID, Method string
			Params     struct {
				ThreadID, ExpectedTurnID string
				Input                    []struct{ Type, Text, URL string }
			}
		}
		if json.Unmarshal([]byte(line), &f) != nil || f.Method != "turn/steer" || f.Params.ThreadID != "main" || f.Params.ExpectedTurnID != turn || len(f.Params.Input) != 1+len(pictures) || f.Params.Input[0].Type != "text" || f.Params.Input[0].Text != text {
			w.t.Fatal(line)
		}
		for i, url := range pictures {
			if p := f.Params.Input[i+1]; p.Type != "image" || p.URL != url {
				w.t.Fatal(line)
			}
		}
		return f.ID
	case <-time.After(5 * time.Second):
		w.t.Fatal("nothing went into the turn")
		return ""
	}
}

func TestCodexAsksWithoutWaiting(t *testing.T) {
	const answer = "Which color?\nBlue\n\nWhat name?\nBob"
	d := newDeveloper(map[string]string{"Which color?": "Blue", "What name?": "Bob"})
	var log report
	w, turn := codexAsking(t, &log, Request{Ask: d.ask})
	w.says(codexOpenQuestions)
	same(t, d.saw(t), `[{"id":"0","title":"Which color?","options":["Red","Blue"]},{"id":"1","title":"What name?","options":[]}]`)
	id := w.steers("m", answer)
	// The end of the turn waits for what Codex says to the answer.
	w.says(fmt.Sprintf(codexDone, "m"))
	select {
	case err := <-turn:
		t.Fatal("ended before the answer was delivered", err)
	case <-time.After(20 * time.Millisecond):
	}
	w.says(fmt.Sprintf(`{"id":%q,"result":{"turnId":"m"}}`, id))
	if err := ends(t, turn); err != nil || len(log.main) != 0 {
		t.Fatal(err, log.main)
	}
	w.hearsNoMore()

	// An answer that Codex could not take any more starts another turn.
	log = report{}
	w, turn = codexAsking(t, &log, Request{Ask: d.ask, Effort: "high"})
	w.says(codexOpenQuestions)
	d.saw(t)
	id = w.steers("m", answer)
	w.says(fmt.Sprintf(codexDone, "m"), fmt.Sprintf(`{"id":%q,"error":{"code":-32600,"message":"no active turn to steer"}}`, id))
	w.hears(`"id":1`, `"method":"turn/start"`, `"text":"Which color?\nBlue\n\nWhat name?\nBob"`, `"effort":"high"`, `"threadId":"main"`)
	w.says(`{"id":1,"result":{"turn":{"id":"m2"}}}`, fmt.Sprintf(codexAnswer, "main", "m2", "Blue it is."), fmt.Sprintf(codexDone, "m2"))
	if err := ends(t, turn); err != nil || !slices.Equal(log.main, []string{"Blue it is."}) {
		t.Fatal(err, log.main)
	}
	w.hearsNoMore()

	// So does one that comes as the turn ends.
	w, turn = codexAsking(t, &log, Request{Ask: func(ctx context.Context, _ []Question) (map[string]string, error) {
		<-ctx.Done()
		return map[string]string{"0": "Blue", "1": "Bob"}, nil
	}})
	w.says(codexOpenQuestions, fmt.Sprintf(codexDone, "m"))
	w.hears(`"method":"turn/start"`, `Which color?\nBlue`)
	w.says(`{"id":1,"result":{"turn":{"id":"m2"}}}`, fmt.Sprintf(codexDone, "m2"))
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
}

func TestCodexGoesOnWithoutAnAnswer(t *testing.T) {
	// Nobody has answered by the end of the turn. The conversation keeps the text.
	d := newDeveloper(nil)
	var log report
	w, turn := codexAsking(t, &log, Request{Ask: d.ask})
	w.says(codexOpenQuestions)
	if got := d.saw(t)[0].Unanswered; got != "Which color?\n- Red\n- Blue\n\nWhat name?" {
		t.Fatalf("%q", got)
	}
	w.says(fmt.Sprintf(codexAnswer, "main", "m", "I took red."), fmt.Sprintf(codexDone, "m"))
	if err := ends(t, turn); err != nil || !slices.Equal(log.main, []string{"I took red."}) {
		t.Fatal(err, log.main)
	}
	<-d.left
	w.hearsNoMore()

	// Nobody can answer, or no card can hold the question. Then it stays a text.
	for name, tc := range map[string]struct {
		req   Request
		frame string
	}{
		"nobody":   {Request{}, codexOpenQuestions},
		"too long": {Request{Ask: d.ask}, strings.Replace(codexOpenQuestions, `"title":"What name?"`, `"title":"`+strings.Repeat("ж", maxQuestion+1)+`"`, 1)},
		"no title": {Request{Ask: d.ask}, strings.Replace(codexOpenQuestions, `"title":"What name?"`, `"title":""`, 1)},
	} {
		log = report{}
		w, turn = codexAsking(t, &log, tc.req)
		w.says(tc.frame, fmt.Sprintf(codexDone, "m"))
		if err := ends(t, turn); err != nil || len(log.main) != 1 || !strings.HasPrefix(log.main[0], "Which color?\n- Red") || len(d.asked) != 0 {
			t.Fatal(name, err, log.main, len(d.asked))
		}
	}

	// The account must be the same when the answer comes.
	w, turn = codexAsking(t, &log, Request{Ask: newDeveloper(map[string]string{"Which color?": "Blue", "What name?": "Bob"}).ask, current: func() bool { return false }})
	w.says(codexOpenQuestions, `{"method":"account/updated","params":{}}`)
	if err := ends(t, turn); !errors.Is(err, accountChanged) {
		t.Fatal(err)
	}
	w.hearsNoMore()
}

func TestCodexHearsMessagesThroughoutTheTurn(t *testing.T) {
	queue, waits, left := make(chan string), make(chan bool, 9), make(chan bool, 9)
	var log report
	w, turn := codexAsking(t, &log, Request{Next: func(ctx context.Context) (string, []Picture, error) {
		waits <- true
		select {
		case text := <-queue:
			return text, nil, nil
		case <-ctx.Done():
			left <- true
			return "", nil, ctx.Err()
		}
	}})
	wait := func() {
		t.Helper()
		select {
		case <-waits:
		case <-time.After(5 * time.Second):
			t.Fatal("Codex did not listen for the next message")
		}
	}
	for _, text := range []string{"First", "Second", "While asleep", "Awake again"} {
		wait()
		if text == "While asleep" {
			w.says(fmt.Sprintf(codexSleep, "started"))
		}
		queue <- text
		w.says(fmt.Sprintf(`{"id":%q,"result":{"turnId":"m"}}`, w.steers("m", text)))
		if text == "While asleep" {
			w.says(fmt.Sprintf(codexSleep, "completed"))
		}
	}
	wait()
	w.says(fmt.Sprintf(codexDone, "m"))
	if err := ends(t, turn); err != nil || len(log.main) != 0 {
		t.Fatal(err, log.main)
	}
	<-left
	w.hearsNoMore()
}

func TestCodexCarriesRejectedMessageIntoNextTurn(t *testing.T) {
	queue := make(chan string, 2)
	queue <- "First"
	queue <- "Second"
	pictured := map[string][]Picture{"First": {{Type: "image/png", Data: []byte("one")}}, "Second": {{Type: "image/jpeg", Data: []byte("two")}}}
	var log report
	w, turn := codexAsking(t, &log, Request{Next: func(ctx context.Context) (string, []Picture, error) {
		select {
		case text := <-queue:
			return text, pictured[text], nil
		case <-ctx.Done():
			return "", nil, ctx.Err()
		}
	}})
	const png, jpeg = "data:image/png;base64,b25l", "data:image/jpeg;base64,dHdv"
	id := w.steers("m", "First", png)
	w.says(fmt.Sprintf(codexDone, "m"), fmt.Sprintf(`{"id":%q,"error":{"code":-32600,"message":"no active turn to steer"}}`, id))
	w.hears(`"method":"turn/start"`, `"text":"First"`, `{"type":"image","url":"`+png+`"}`)
	w.says(`{"id":1,"result":{"turn":{"id":"m2"}}}`)
	w.says(fmt.Sprintf(`{"id":%q,"result":{"turnId":"m2"}}`, w.steers("m2", "Second", jpeg)), fmt.Sprintf(codexDone, "m2"))
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}
	w.hearsNoMore()
}

// The signed Codex asks without waiting and sleeps. An answer wakes it up.
func TestSignedCodexAsksWithoutWaiting(t *testing.T) {
	answers := map[string]string{"0": "Blue", "1": "Bob"}
	say := func(id, text string) fields {
		message := codexText(text)
		message["id"] = id
		return message
	}
	for name, tc := range map[string]struct {
		ask   func(context.Context, []Question) (map[string]string, error)
		model func(answered, slept bool) fields
		main  []string
	}{
		"during its sleep": {func(context.Context, []Question) (map[string]string, error) {
			time.Sleep(time.Second)
			return answers, nil
		}, func(answered, slept bool) fields {
			if !slept {
				return codexFunction("clock", "sleep", fields{"duration_ms": 20000})
			}
			return say("end", fmt.Sprint("Answered: ", answered))
		}, []string{"Answered: true"}},
		"as the turn ends": {func(ctx context.Context, _ []Question) (map[string]string, error) {
			<-ctx.Done()
			return answers, nil
		}, func(answered, _ bool) fields {
			if !answered {
				return say("guess", "I took red.")
			}
			return say("end", "Blue it is.")
		}, []string{"I took red.", "Blue it is."}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var log report
			req := log.request(nil)
			// Codex gives this tool only to models that know it.
			req.Ask, req.Model = tc.ask, "gpt-6.2-astra"
			began := time.Now()
			if err := signedCodexTurn(t.Context(), t, req, log.emit, func(input string) fields {
				if codexOutput(input, "request_user_input_async") == "" {
					return codexFunction("", "request_user_input_async", fields{"questions": []fields{{"title": "Which color?", "options": []string{"Red", "Blue"}}, {"title": "What name?"}}})
				}
				return tc.model(strings.Contains(input, `"text":"Which color?\nBlue\n\nWhat name?\nBob"`), codexOutput(input, "sleep") != "")
			}); err != nil || !slices.Equal(log.main, tc.main) || time.Since(began) > 15*time.Second {
				t.Fatal(err, log.main, time.Since(began))
			}
		})
	}
}
