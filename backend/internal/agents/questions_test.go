package agents

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// developer answers questions by their title and keeps what was asked. Without answers
// every question stays open.
type developer struct {
	answers map[string]string
	asked   chan []Question
	left    chan bool
}

func newDeveloper(answers map[string]string) *developer {
	return &developer{answers, make(chan []Question, 99), make(chan bool, 9)}
}

func (d *developer) ask(ctx context.Context, questions []Question) (map[string]string, error) {
	said := map[string]string{}
	for _, q := range questions {
		title, _, _ := strings.Cut(q.Title, "\n")
		said[q.ID] = d.answers[title]
	}
	d.asked <- questions
	if len(d.answers) == 0 {
		<-ctx.Done()
		d.left <- true
		return nil, ctx.Err()
	}
	return said, nil
}

func (d *developer) saw(t *testing.T) []Question {
	t.Helper()
	select {
	case questions := <-d.asked:
		return questions
	case <-time.After(5 * time.Second):
		t.Fatal("nobody asked the developer")
		return nil
	}
}

func same(t *testing.T, got any, want string) {
	t.Helper()
	if raw, _ := json.Marshal(got); string(raw) != want {
		t.Errorf("got  %s\nwant %s", raw, want)
	}
}

func TestAnAnswerNamesOptionsAndOwnWords(t *testing.T) {
	for _, tc := range []struct {
		several      bool
		answer, want string
	}{
		{false, "Large", `[[2],""]`},
		{false, " Large\n", `[[2],""]`},
		{false, "Large, but not today", `[null,"Large, but not today"]`},
		{false, "Small\nLarge", `[null,"Small\nLarge"]`},
		{true, "Large\nSmall\nLarge", `[[0,2],""]`},
		{true, "Small\n\n and a tiny one \nfor the shop", `[[0],"and a tiny one\nfor the shop"]`},
		{true, "None of them", `[null,"None of them"]`},
	} {
		chosen, own := Question{Options: []string{"Small", "Medium", "Large"}, Multiple: tc.several}.picks(tc.answer)
		same(t, []any{chosen, own}, tc.want)
	}
	for answer, want := range map[string]string{
		"(Recommended) Red: warm": "Red: warm", "5 retries (recommended)": "5 retries", "(Recommended): Red": "Red",
		"(Recommended) Small\nLarge": "Small\nLarge", "Not (recommended) by us": "Not (recommended) by us",
	} {
		if got := Unmarked(answer); got != want {
			t.Errorf("%q", got)
		}
	}
}

// What Antigravity 1.5.25 and 1.6.4 send for a question.
const antigravityForm = `{"id":"jetski-acp-front:%d","jsonrpc":"2.0","method":"elicitation/create","params":{"sessionId":"main","toolCallId":%q,"mode":"form","message":"The agent has 2 questions.","requestedSchema":{"type":"object","properties":%s}}}`

func TestAntigravityAsksWithOptions(t *testing.T) {
	d := newDeveloper(map[string]string{"Which color?": "Blue: cold", "Which sizes?": "Small\nLarge\nand XXL", "Which tenth?": "Neither", "Which second?": "No"})
	var log report
	req := log.request(nil)
	req.Ask = d.ask
	req.team.start("call_m", "Reader")
	req.team.acts("f4cc60c0-173d-4bc1-a761-59b07b933915", "call_m")
	w, _, turn := acpTurn(t, "antigravity", req, log.emit)
	w.says(fmt.Sprintf(antigravityForm, 2, "call_1", `{"q1":{"type":"string","title":"Which color?","oneOf":[{"const":"1","title":"(Recommended) Red: warm"},{"const":"2","title":"Blue: cold"}]},"q1_other":{"type":"string","title":"Other","description":"Optional free-form answer to: Which color?"},"q2":{"type":"array","title":"Which sizes?","items":{"anyOf":[{"const":"1","title":"Small"},{"const":"2","title":"Medium"},{"const":"3","title":"Large"}]}},"q2_other":{"type":"string","title":"Other","description":"Optional free-form answer to: Which sizes?"}}`))
	same(t, d.saw(t), `[{"id":"q1","title":"Which color?","options":["(Recommended) Red: warm","Blue: cold"]},{"id":"q2","title":"Which sizes?","options":["Small","Medium","Large"],"multiple":true}]`)
	w.hears(`"id":"jetski-acp-front:2"`, `"result":{"action":"accept","content":{"q1":"2","q2":["1","3"],"q2_other":"and XXL"}}`)

	// It sorts the names of its fields as words. The call of a subagent names its conversation.
	const yes = `"type":"string","oneOf":[{"const":"1","title":"Yes"},{"const":"2","title":"No"}]`
	w.says(fmt.Sprintf(antigravityForm, 3, "f4cc60c0-173d-4bc1-a761-59b07b933915:call_s", `{"q10":{"title":"Which tenth?",`+yes+`},"q10_other":{"type":"string"},"q2":{"title":"Which second?",`+yes+`},"q2_other":{"type":"string"}}`))
	same(t, d.saw(t), `[{"id":"q2","title":"Which second?","options":["Yes","No"],"by":"Reader"},{"id":"q10","title":"Which tenth?","options":["Yes","No"],"by":"Reader"}]`)
	w.hears(`"content":{"q10_other":"Neither","q2":"2"}`)

	// What GateRook cannot show, Antigravity writes into the conversation itself.
	for i, form := range []string{`{"q1":{"type":"object","title":"Which color?"}}`, `{}`, `[]`, `{"q1":{"type":"string","title":"` + strings.Repeat("ж", maxQuestion+1) + `"}}`} {
		w.says(fmt.Sprintf(antigravityForm, 4+i, "call_2", form))
		w.hears(fmt.Sprintf(`"id":"jetski-acp-front:%d"`, 4+i), `"error"`)
	}
	w.says(acpUpdates("main", acpText("Thank you.")), acpEnd)
	if err := ends(t, turn); err != nil || !slices.Equal(log.main, []string{"Thank you."}) || len(d.asked) != 0 {
		t.Fatal(err, log.main, len(d.asked))
	}
	w.hearsNoMore()
	if s := fmt.Sprint(providers["antigravity"].capabilities()["elicitation"]); s != "map[form:map[]]" {
		t.Fatal("Antigravity does not learn that GateRook shows questions", s)
	}
}

func TestCursorAsksWithOptions(t *testing.T) {
	const asks = `{"jsonrpc":"2.0","id":%d,"method":"cursor/ask_question","params":{"toolCallId":"q","title":"Choose","questions":%s}}`
	const color = `{"id":"color","prompt":"Which color?","options":[{"id":"r","label":"Red"},{"id":"b","label":"Blue"}],"allowMultiple":false}`
	const sizes = `{"id":"sizes","prompt":"Which sizes?","options":[{"id":"s","label":"Small"},{"id":"l","label":"Large"}],"allowMultiple":true}`
	d := newDeveloper(map[string]string{"Which color?": "Red", "Which sizes?": "Small\nLarge"})
	var log report
	req := log.request(nil)
	req.Ask = d.ask
	w, _, turn := acpTurn(t, "cursor", req, log.emit)
	w.says(fmt.Sprintf(asks, 2, "["+color+","+sizes+"]"))
	same(t, d.saw(t), `[{"id":"color","title":"Which color?","options":["Red","Blue"]},{"id":"sizes","title":"Which sizes?","options":["Small","Large"],"multiple":true}]`)
	w.hears(`"id":2`, `"answers":[{"questionId":"color","selectedOptionIds":["r"]},{"questionId":"sizes","selectedOptionIds":["s","l"]}],"outcome":"answered"`)

	// Cursor takes no own words. None of the answers may get lost over them.
	d.answers["Which sizes?"] = "Small\nand a tiny one"
	w.says(fmt.Sprintf(asks, 3, "["+color+","+sizes+"]"))
	d.saw(t)
	w.hears(`"id":3`, `"outcome":"skipped"`, `"reason":"Developer response:\nWhich color?\nRed\nWhich sizes?\nSmall\nand a tiny one"`)

	// A question that GateRook cannot show does not end the turn.
	for i, questions := range []string{`[]`, `[` + color + `,` + color + `]`, `[{"id":"x","prompt":"","options":[]}]`, `"all"`} {
		w.says(fmt.Sprintf(asks, 4+i, questions))
		w.hears(fmt.Sprintf(`"id":%d`, 4+i), `"outcome":"skipped"`, `the developer has not seen them`)
	}
	w.says(acpEnd)
	if err := ends(t, turn); err != nil || len(d.asked) != 0 {
		t.Fatal(err, len(d.asked))
	}
}

func TestCopilotAsksWithAForm(t *testing.T) {
	const asks = `{"jsonrpc":"2.0","id":%d,"method":"elicitation/create","params":{"sessionId":"main","mode":%q,"message":"Set it up","requestedSchema":{"type":"object","properties":%s}}}`
	const zone = `"zone":{"type":"string","title":"Zone","enum":["EU","US"]}`
	d := newDeveloper(map[string]string{"Set it up": "EU"})
	var log report
	req := log.request(nil)
	req.Ask = d.ask
	w, _, turn := acpTurn(t, "copilot", req, log.emit)
	// The questions keep their order.
	for id := range 9 {
		w.says(fmt.Sprintf(asks, 20+id, "form", `{`+zone+`,"area":{"type":"string","title":"Area"}}`))
		same(t, d.saw(t), `[{"id":"zone","title":"Set it up\nZone","options":["EU","US"]},{"id":"area","title":"Set it up\nArea","options":[]}]`)
		w.hears(`"content":{"area":"EU","zone":"EU"}`)
	}
	for id, tc := range []struct{ field, answer, want string }{
		{`{"type":"string","oneOf":[{"const":"eu-1","title":"Europe"}]}`, "Europe", `"accept","content":{"x":"eu-1"}`},
		{`{"type":"array","items":{"type":"string","enum":["a","b","c"]}}`, "a\nc", `"accept","content":{"x":["a","c"]}`},
		{`{"type":"boolean"}`, "Yes", `"accept","content":{"x":true}`},
		{`{"type":"boolean"}`, "No", `"accept","content":{"x":false}`},
		{`{"type":"integer","description":"How many?"}`, "12", `"accept","content":{"x":12}`},
		{`{"type":"number"}`, "a dozen", `"accept","content":{"x":"a dozen"}`},
		{`{"type":"string"}`, "12", `"accept","content":{"x":"12"}`},
		// Its lists take no own words.
		{`{"type":"string","enum":["a","b"]}`, "Something else", `"decline"`},
	} {
		d.answers["Set it up"] = tc.answer
		w.says(fmt.Sprintf(asks, 40+id, "form", `{"x":`+tc.field+`}`))
		d.saw(t)
		w.hears(fmt.Sprintf(`"id":%d`, 40+id), `"result":{"action":`+tc.want)
	}
	for id, form := range [][2]string{{"url", `{` + zone + `}`}, {"form", `{"x":{"type":"string","format":"email"}}`}, {"form", `{"x":{"type":"array"}}`}, {"form", `{"x":7}`}, {"form", `null`}} {
		w.says(fmt.Sprintf(asks, 60+id, form[0], form[1]))
		w.hears(fmt.Sprintf(`"id":%d`, 60+id), `"action":"decline"`)
	}
	w.says(acpEnd)
	if err := ends(t, turn); err != nil || len(d.asked) != 0 {
		t.Fatal(err, len(d.asked))
	}
}

func TestCodexGoesOnWithoutAQuestionThatNobodySaw(t *testing.T) {
	w, lines := newWire(t)
	s := session{in: w, out: lines, cancel: w.hangUp}
	d := newDeveloper(map[string]string{"Which one?": strings.Repeat("ж", 9000)})
	turn := make(chan error, 1)
	go func() { turn <- s.stream(t.Context(), Request{Ask: d.ask}, nil, "a", "b", func(Event) {}) }()
	const asks = `{"method":"item/tool/requestUserInput","id":%d,"params":{"threadId":"a","turnId":"b","questions":[{"id":"one","question":%q,"options":[{"label":"Yes"},{"label":"No"}]}]}}`
	w.says(fmt.Sprintf(asks, 1, strings.Repeat("ж", maxQuestion+1)))
	w.hears(`"id":1`, `"one":{"answers":["`+unseen+`"]}`)
	// The limits count characters, not bytes.
	w.says(fmt.Sprintf(asks, 2, "Which one?\n"+strings.Repeat("ж", maxQuestion-20)))
	d.saw(t)
	w.hears(`"id":2`, strings.Repeat("ж", 9000))
	w.says(`{"method":"turn/completed","params":{"threadId":"a","turn":{"id":"b","status":"completed"}}}`)
	if err := ends(t, turn); err != nil || len(d.asked) != 0 {
		t.Fatal(err, len(d.asked))
	}
}

const (
	claudeAsksDeveloper = `{"type":"control_request","request_id":%q,"request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":%[1]q,"input":{"metadata":{"source":"x"},"questions":[{"question":"Which color?","header":"Color","multiSelect":false,"options":[{"label":"Red (Recommended)","description":"Warm."},{"label":"Blue","description":""}]},{"question":"Which sizes?","header":"Sizes","multiSelect":true,"options":[{"label":"Small","description":"S"},{"label":"Large","description":"L"}]}]}}}`
	claudeQuestions     = `[{"id":"0","title":"Which color?","options":["Red (Recommended)","Blue"],"details":["Warm.",""]},{"id":"1","title":"Which sizes?","options":["Small","Large"],"multiple":true,"details":["S","L"]}]`
)

func claudeAsking(t *testing.T, d *developer) (*wire, chan error) {
	var log report
	w, lines := newWire(t)
	req := log.request(nil)
	req.Session, req.Ask = claudeTestSession, d.ask
	turn := make(chan error, 1)
	go func() { turn <- (&claudeStream{input: w, lines: lines}).turn(t.Context(), req, 0, log.emit) }()
	w.hears(`"content":"Go"`)
	w.hears(`"subtype":"get_usage"`)
	return w, turn
}

func TestClaudeAsksWithOptions(t *testing.T) {
	d := newDeveloper(map[string]string{"Which color?": "Red (Recommended)", "Which sizes?": "Small\nLarge\nand XXL"})
	w, turn := claudeAsking(t, d)
	w.says(fmt.Sprintf(claudeAsksDeveloper, "ask"))
	same(t, d.saw(t), claudeQuestions)
	w.hears(`"request_id":"ask"`, `"behavior":"allow"`, `"answers":{"Which color?":"Red (Recommended)","Which sizes?":"Small, Large, and XXL"}`, `"metadata":{"source":"x"}`, `"header":"Color"`)
	w.says(strings.Replace(fmt.Sprintf(claudeAsksDeveloper, "none"), `"questions":[`, `"questions":[],"all":[`, 1))
	w.hears(`"request_id":"none"`, `"behavior":"deny"`, "the developer has not seen them")
	w.says(fmt.Sprintf(claudeState, "running"), fmt.Sprintf(claudeResult, "Done.", 5), fmt.Sprintf(claudeState, "idle"))
	if err := ends(t, turn); err != nil {
		t.Fatal(err)
	}

	// Claude takes a question back, and the process can end with one open. Nobody waits then.
	d = newDeveloper(nil)
	w, turn = claudeAsking(t, d)
	for _, id := range []string{"withdrawn", "open"} {
		w.says(fmt.Sprintf(claudeAsksDeveloper, id))
		d.saw(t)
	}
	w.says(`{"type":"control_cancel_request","request_id":"unknown"}`, `{"type":"control_cancel_request","request_id":"withdrawn"}`)
	<-d.left
	if len(d.left) != 0 {
		t.Fatal("took the other question back as well")
	}
	w.hangUp()
	if err := ends(t, turn); !errors.Is(err, protocolError) {
		t.Fatal(err)
	}
	<-d.left
	w.hearsNoMore()
}

func TestClaudeAsksOnlyWhereSomebodyAnswers(t *testing.T) {
	ask := func(req Request) string {
		var input bytes.Buffer
		f := claudeFrame{RequestID: "request"}
		f.Request.Subtype, f.Request.ToolName = "can_use_tool", claudeAsk
		f.Request.Input = json.RawMessage(`{"questions":[{"question":"Go on?","options":[{"label":"Yes"},{"label":"No"}]}]}`)
		if err := (&claudeStream{input: claudeWrite{&input}}).permission(t.Context(), req, 0, f); err != nil {
			t.Fatal(err)
		}
		return input.String()
	}
	d := newDeveloper(map[string]string{"Go on?": "Yes"})
	var live atomic.Bool
	if got := ask(Request{current: func() bool { return true }}); !strings.Contains(got, `"behavior":"deny"`) {
		t.Error("asked nobody", got)
	}
	if got := ask(Request{current: live.Load, Ask: d.ask}); !strings.Contains(got, `"behavior":"deny"`) || len(d.asked) != 0 {
		t.Error("asked for another account", got)
	}
	live.Store(true)
	if got := ask(Request{current: live.Load, Ask: d.ask}); !strings.Contains(got, `"answers":{"Go on?":"Yes"}`) {
		t.Error(got)
	}
	if got := ask(Request{current: live.Load, Ask: func(ctx context.Context, q []Question) (map[string]string, error) {
		live.Store(false)
		return d.ask(ctx, q)
	}}); !strings.Contains(got, `"behavior":"deny"`) || strings.Contains(got, "answers") {
		t.Error("answered another account", got)
	}
}

// The signed Claude Code asks, and its model reads the answers.
func TestSignedClaudeAsksTheDeveloper(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	d := newDeveloper(map[string]string{"Which color?": "Blue", "Which sizes?": "Small\nLarge\nand XXL"})
	var log report
	req := log.request(nil)
	req.Ask = d.ask
	var asks struct{ Request struct{ Input fields } }
	json.Unmarshal(fmt.Appendf(nil, claudeAsksDeveloper, "ask"), &asks)
	last := ""
	_, turn := signedClaudeTurn(t, temp(t), req, log.emit, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if bytes.Contains(body, []byte(`"tool_result"`)) {
			last = string(body)
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		claudeModelStub(w, r, fields{"type": "tool_use", "name": claudeAsk, "input": asks.Request.Input})
	})
	same(t, d.saw(t), claudeQuestions)
	if err := ends(t, turn); err != nil {
		t.Fatal(err, log.main)
	}
	for _, want := range []string{`\"Which color?\"=\"Blue\"`, `\"Which sizes?\"=\"Small, Large, and XXL\"`} {
		if !strings.Contains(last, want) {
			t.Error(want, "is missing in", last[max(0, strings.Index(last, "tool_result")-200):])
		}
	}
}

// The signed Antigravity CLI asks, and its model reads the answers.
func TestSignedAntigravityAsksTheDeveloper(t *testing.T) {
	ask := func(t *testing.T, d *developer, option string) (said []string, heard chan string) {
		var log report
		req := log.request(rowsService)
		req.Ask, heard = d.ask, make(chan string, 9)
		if err := signedAntigravity(t, req, log.emit, func(body []byte) fields {
			if bytes.Contains(body, []byte(`"ask_question"`)) && !bytes.Contains(body, []byte(`"name":"mcp_gaterook_list_connections"`)) {
				t.Error("the model does not know the tools of GateRook")
			}
			if i := bytes.Index(body, []byte(`"functionResponse"`)); i >= 0 {
				heard <- string(body[i:])
			} else if bytes.Contains(body, []byte(`"ask_question"`)) {
				return geminiCall("ask_question", fields{"questions": []fields{
					{"question": "Which color?", "options": []string{"(Recommended) Red: warm", option}, "is_multi_select": false},
					{"question": "Which sizes?", "options": []string{"Small", "Medium", "Large"}, "is_multi_select": true},
				}})
			}
			return fields{"text": "Going on."}
		}); err != nil {
			t.Fatal(err)
		}
		return log.main, heard
	}
	d := newDeveloper(map[string]string{"Which color?": "Blue: cold", "Which sizes?": "Small\nLarge\nand XXL"})
	said, heard := ask(t, d, "Blue: cold")
	same(t, d.saw(t), `[{"id":"q1","title":"Which color?","options":["(Recommended) Red: warm","Blue: cold"]},{"id":"q2","title":"Which sizes?","options":["Small","Medium","Large"],"multiple":true}]`)
	if got := <-heard; !strings.Contains(got, `"output":"A1: Blue: cold\nA2: Small, Large, and XXL"`) || !slices.Equal(said, []string{"Going on."}) {
		t.Fatalf("%s %q", got, said)
	}
	// It writes a question that no card can hold into the conversation.
	said, heard = ask(t, d, strings.Repeat("ж", maxOption+1))
	if len(d.asked)+len(heard) != 0 || len(said) != 1 || !strings.Contains(said[0], "Which color?") || !strings.Contains(said[0], "[3] Large") {
		t.Fatalf("%d %d %q", len(d.asked), len(heard), said)
	}
}

func geminiCall(name string, args fields) fields {
	return fields{"functionCall": fields{"id": "call_" + name, "name": name, "args": args}}
}

// signedAntigravity sends one message through the signed CLI. A stub stands in for the
// model, so this needs no account and nothing leaves the computer.
func signedAntigravity(t *testing.T, req Request, emit func(Event), model func(body []byte) fields) error {
	t.Helper()
	if os.Getenv("GATEROOK_TEST_ACP") != "1" {
		t.Skip("requires the signed Antigravity CLI")
	}
	p := providers["antigravity"]
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second+longCall)
	defer cancel()
	dir := cmp.Or(req.Profile, temp(t))
	exe, err := p.resolve(ctx)
	if err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(dir, ".gemini/antigravity-cli/settings.json")
	if err := errors.Join(os.MkdirAll(filepath.Dir(settings), 0700), os.WriteFile(settings, []byte(`{"modelProvider":"gemini"}`), 0600)); err != nil {
		t.Fatal(err)
	}
	b, _, err := openBridge(ctx, req, nil)
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/v1beta/") {
			r.Host = b.address
			b.ServeHTTP(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		answer, _ := json.Marshal(fields{"candidates": []fields{{"content": fields{"role": "model", "parts": []fields{model(body)}}, "finishReason": "STOP"}}, "usageMetadata": fields{"totalTokenCount": 15}})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\n", answer)
	}))
	defer front.Close()
	work, remove, err := p.scratch(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	args, env := p.prepare(exe, dir, p.args)
	running, stop := context.WithCancel(ctx)
	cmd, err := managedCmd(running, exe, dir, work, nil, args, append(env, "GEMINI_API_KEY=made-up", "GOOGLE_GEMINI_BASE_URL="+front.URL), front.Listener.Addr().(*net.TCPAddr).Port, p.id)
	if err != nil {
		t.Fatal(err)
	}
	s, err := p.startACP(running, cmd, stop)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	s.req, s.emit, s.bridge = req, emit, b
	if _, err := s.open(ctx, work, front.URL+b.path, req.Session); err != nil {
		t.Fatal(err)
	}
	emit(Event{Kind: "session", Session: s.id})
	if s.records, err = openRecords(dir, s.id, req.team); err != nil {
		t.Fatal(err)
	}
	defer s.records.watch(ctx)()
	return s.converse(ctx, acpPrompt(req.Prompt, req.Pictures))
}

// The model of Cursor gets no question tool in a session like this, so GateRook lends it one.
func TestCursorAsksWithTheToolOfGateRook(t *testing.T) {
	var asked []Question
	current := true
	req := Request{Agent: "cursor", current: func() bool { return current }, Ask: func(_ context.Context, questions []Question) (map[string]string, error) {
		asked = questions
		return map[string]string{"1": "Medium", "2": "Red\nand a border"}, nil
	}}
	offers := func(r Request) bool {
		return slices.ContainsFunc(r.offered(0), func(tool fields) bool { return tool["name"] == AskTool })
	}
	if !offers(req) {
		t.Fatal("Cursor cannot ask")
	}
	for _, app := range []string{"codex", claudeID, "copilot", "antigravity"} {
		if offers(Request{Agent: app, Ask: req.Ask}) {
			t.Error(app, "has two tools for the same thing")
		}
	}
	if offers(Request{Agent: "cursor"}) || offers(Request{Agent: "cursor", Ask: req.Ask, Once: true}) {
		t.Error("asks where nobody answers")
	}

	call := func(args string) (string, error) {
		result, err := invokeTool(t.Context(), req, nil, AskTool, json.RawMessage(args))
		return result.Text, err
	}
	const questions = `{"questions":[{"question":"Which size?","options":["Small","Medium"]},{"question":"Which colors?","options":["Red","Blue"],"multiple":true}]}`
	text, err := call(questions)
	if want := "Developer response:\nWhich size?\nMedium\nWhich colors?\nRed\nand a border"; err != nil || text != want {
		t.Fatal(text, err)
	}
	if want := []Question{{ID: "1", Title: "Which size?", Options: []string{"Small", "Medium"}}, {ID: "2", Title: "Which colors?", Options: []string{"Red", "Blue"}, Multiple: true}}; !reflect.DeepEqual(asked, want) {
		t.Fatalf("%+v", asked)
	}
	// A question is no change, so a turn that only reads asks as well.
	req.ReadOnly = true
	if _, err := call(questions); err != nil {
		t.Error(err)
	}
	asked = nil
	for _, args := range []string{`{}`, `{"questions":[]}`, `{"questions":[{"question":" "}]}`, `{"questions":[{"question":"A?","secret":true}]}`, `[]`} {
		if text, err := call(args); err == nil || text != unseen || asked != nil {
			t.Error(args, text, err)
		}
	}
	current = false
	if _, err := call(questions); !errors.Is(err, accountChanged) {
		t.Error("an answer went to a turn that is over", err)
	}
	req.Agent = "codex"
	if _, err := call(questions); err == nil {
		t.Error("another app used it")
	}
}
