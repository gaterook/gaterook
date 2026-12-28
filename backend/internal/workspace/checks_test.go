package workspace

import (
	"errors"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/git/gittest"
	"github.com/gaterook/gaterook/backend/internal/grai"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// passTest records that the agent has tested the present work of a run on Dev.
func passTest(t *testing.T, s *Service, id string) {
	t.Helper()
	change(t, s, func(st *state) {
		r := st.find(id)
		set, err := inspectSet(t.Context(), st, r, "")
		if err != nil {
			t.Fatal(err)
		}
		r.Tests = map[string]*test{onDev: {tested: tested{Environment: onDev, State: passed, Checks: []check{{Title: "It works", Result: passed}}}, ID: "test", Digest: set.digest}}
	})
}

// afterWork is a desk whose run has finished in a folder without Git. Its repository was
// taken out after a merge. No Git is started.
func afterWork(t *testing.T, status string, do func(*desk)) {
	t.Helper()
	places := programs.Places
	programs.Places = func() []string { return nil }
	t.Cleanup(func() { programs.Places = places })
	atDesk(t, func(d *desk) {
		found, err := git.Open(d.Context(), realTemp(d.T))
		if err != nil || found.Repository != nil {
			d.Fatal(found, err)
		}
		change(d.T, d.s, func(st *state) {
			st.Roots["docs"] = folder{Path: found.Root, Name: "docs"}.known(found)
			st.Drafts["run"] = draft{Text: "a note", Revision: 3}
			r := st.find("run")
			r.Status = status
			r.Checkouts = []checkout{{ID: "docs", Name: "docs", Direct: true}}
			r.Grants = []grant{{Folder: "docs", Directory: found.Root, Root: found.Root, Identity: found.Identity}}
			r.Removed = []removed{{checkout{ID: "api", Name: "api", Base: "main", Branch: "update/retry", Merged: true, Into: "develop"}, grant{Folder: "api", Merged: "4f2e"}}}
			r.Messages = []message{{Role: "You", Text: "Stop the retries"}, {Role: "codex", Text: "Done."}}
		})
		do(d)
	})
}

func (d *desk) give(method string, input map[string]any) error {
	d.Helper()
	request := map[string]any{"id": "run", "revision": storedRun(d.T, d.s).Revision}
	maps.Copy(request, input)
	_, err := d.s.direct(d.Context(), method, encodeRun(d.T, request), oneModel("codex account"), d.play)
	synctest.Wait()
	return err
}

func (d *desk) reviewed() map[string]any {
	d.Helper()
	v, err := d.s.review(d.Context(), "review.diff", []byte(`{"id":"run"}`))
	if err != nil {
		d.Fatal(err)
	}
	return v.(map[string]any)
}

// check starts a test the way the page does. It returns the turn and the IDs of its checks.
func (d *desk) check(environment string, titles ...string) (agents.Request, []string) {
	d.Helper()
	if err := d.give("check.start", map[string]any{"environment": environment, "digest": d.reviewed()["diff"].(git.Diff).Digest, "checks": titles}); err != nil {
		d.Fatal(err)
	}
	req := d.begun()
	ids := []string{}
	for _, found := range regexp.MustCompile(`(?m)^- (\d+-\w+): "`).FindAllStringSubmatch(req.Prompt, -1) {
		ids = append(ids, found[1])
	}
	if len(ids) != len(titles)+1 {
		d.Fatal(ids, req.Prompt)
	}
	return req, ids
}

func (d *desk) report(req agents.Request, id string, good bool, text string) {
	d.Helper()
	if answer, err := req.Found(agents.Finding{Check: id, Passed: good, Text: text}); err != nil || !strings.HasPrefix(answer, "Recorded.") {
		d.Fatal(id, answer, err)
	}
}

func (d *desk) line() *testLine {
	d.Helper()
	r := storedRun(d.T, d.s)
	return (&state{}).view(&r, nil).Test
}

func TestAgentTestsFinishedWork(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		change(d.T, d.s, func(st *state) { st.find("run").Mode = "bypass" })
		req, ids := d.check(onDev, " Retries stop\nafter three\tattempts\u202e ", "Older payments work")
		for _, words := range []string{`- "docs": a folder without Git`, `- "api": commit 4f2e, merged into "develop"`, ids[0] + `: "Dev runs the reviewed changes"`, ids[1] + `: "Retries stop after three attempts"`, ids[2] + `: "Older payments work"`} {
			if !strings.Contains(req.Prompt, words) {
				d.Error("does not say", words, req.Prompt)
			}
		}
		// The mode of the run stays, except that no file changes.
		if req.Confirm != nil || req.ReadOnly || !req.Commands() || !slices.Equal(req.Services.(*grai.Client).Environments, []string{"dev", "stage"}) {
			d.Errorf("%+v", req)
		}
		p := d.expect("Running", "Test these changes on Dev.")
		if v := p.Tests[onDev]; v.State != running || v.Agent != "codex" || len(v.Checks) != 3 || v.Checks[1].Title != "Retries stop after three attempts" || v.Checks[0].Result != "" {
			d.Errorf("%+v", v)
		}
		// The developer can read the work meanwhile, and change nothing about it.
		if _, err := d.s.review(d.Context(), "review.diff", []byte(`{"id":"run"}`)); err != nil {
			d.Error(err)
		}
		if _, err := d.s.review(d.Context(), "review.commit", []byte(`{"id":"run"}`)); !errors.Is(err, busy) {
			d.Error(err)
		}
		if err := d.give("check.start", map[string]any{"environment": onDev, "digest": "any", "checks": []string{"It works"}}); !errors.Is(err, busy) {
			d.Error("began twice", err)
		}

		refused := func(id string, good bool, want error) {
			d.Helper()
			before := storedRun(d.T, d.s).Revision
			if answer, err := req.Found(agents.Finding{Check: id, Passed: good, Text: "It works."}); answer != "" || !errors.Is(err, want) || storedRun(d.T, d.s).Revision != before {
				d.Error(id, answer, err)
			}
		}
		refused(ids[1], true, testFirst)
		refused("1", true, testOther)
		refused("4-"+ids[0][2:], true, testOther)
		d.report(req, ids[0], true, "Dev runs the folder.")
		refused(ids[0], true, testTwice)
		if v := d.line(); v == nil || *v != (testLine{Environment: onDev, State: running, Agent: "codex", Done: 1, Total: 3}) {
			d.Errorf("%+v", v)
		}
		d.report(req, ids[1], true, "Stopped after three.")
		d.report(req, ids[2], true, "Payment 7 was retried.")
		if p := d.expect("Running", "Test these changes on Dev."); p.Tests[onDev].Checks[2] != (check{"Older payments work", passed, "Payment 7 was retried."}) {
			d.Errorf("%+v", p.Tests[onDev])
		}
		d.finish()

		p = d.expect("In review", "The Dev test passed. All checks worked as expected.")
		last := p.Messages[len(p.Messages)-1]
		if v := p.Tests[onDev]; v.State != passed || v.Ended.IsZero() || v.Why != "" || !last.Note || last.Test == nil || last.Test.Checks[1].Finding != "Stopped after three." {
			d.Errorf("%+v %+v", v, last)
		}
		if v := d.reviewed()["tested"].([]string); !slices.Equal(v, []string{onDev}) {
			d.Error("its own request makes the result out of date", v)
		}
		if st, _, err := d.s.read(); err != nil || st.Drafts["run"].Text != "a note" {
			d.Error("lost the draft", err)
		}
		refused(ids[0], false, testOver)

		// The next one has other IDs, and leaves the earlier result in the conversation.
		again, next := d.check(onDev, "Older payments work")
		if next[0] == ids[0] {
			d.Error("the same ID", next)
		}
		refused(next[0], true, testOver)
		req = again
		refused(ids[0], true, testOther)
		d.report(again, next[0], true, "Dev runs the folder.")
		d.report(again, next[1], true, "It works.")
		d.report(again, next[1], false, "Payment 8 stayed open.")
		refused(next[1], true, testTwice)
		d.finish()
		p = d.expect("In review", "The Dev test found a problem. Payment 8 stayed open.")
		if n := len(p.Messages); p.Tests[onDev].State != failed || p.Messages[n-3].Test == nil || p.Messages[n-3].Test.State != passed {
			d.Errorf("%+v", p.Messages)
		}
	})
}

// Only reading is left on Production, whatever the mode of the run is.
func TestACheckOfProductionReachesTheAgentWithoutRights(t *testing.T) {
	afterWork(t, "Merged", func(d *desk) {
		change(d.T, d.s, func(st *state) { st.find("run").Mode = "bypass" })
		req, ids := d.check(onProduction, "Error rates stay low")
		if !req.ReadOnly || req.Confirm != nil || req.Commands != nil || req.Browser != nil || req.Services.(*grai.Client).Environments != nil {
			d.Errorf("%+v", req)
		}
		if d.s.turns["run"].personal.recipient != "" {
			d.Error("a window of the Mac can be given to it")
		}
		if strings.Contains(req.Prompt, `- "docs"`) || !strings.Contains(req.Prompt, `- "api": commit 4f2e, merged into "develop"`) || !strings.Contains(req.Prompt, ids[0]+`: "The release contains the merged commits"`) {
			d.Error(req.Prompt)
		}
		d.report(req, ids[0], false, "Release 41 is older.")
		if answer, err := req.Found(agents.Finding{Check: ids[1], Passed: true, Text: "Fine."}); err != testFirst {
			d.Error(answer, err)
		}
		d.finish()
		if p := d.expect("Merged", "Nothing was checked. Release 41 is older."); p.Tests[onProduction].State != blocked || p.Tests[onProduction].Why != "Release 41 is older." {
			d.Errorf("%+v", p.Tests)
		}
		if err := d.give("check.fix", nil); !errors.Is(err, stale) {
			d.Error("changes merged work", err)
		}
	})
}

func TestATestNeedsFinishedWorkThatThePageShowed(t *testing.T) {
	for status, environment := range map[string]string{"In review": onDev, "Merged": onProduction} {
		afterWork(t, status, func(d *desk) {
			valid := func() map[string]any {
				return map[string]any{"environment": environment, "digest": d.reviewed()["diff"].(git.Diff).Digest, "checks": []string{"It works"}}
			}
			try := func(title string, want error, change func(map[string]any)) {
				d.Helper()
				input := valid()
				change(input)
				before := storedRun(d.T, d.s)
				if err := d.give("check.start", input); !errors.Is(err, want) {
					d.Error(title, err)
				}
				d.quiet()
				if after := storedRun(d.T, d.s); after.Revision != before.Revision || len(after.Tests) != 0 || after.Status != before.Status {
					d.Fatal(title, "left a trace", after.Tests)
				}
			}
			other := map[string]string{onDev: onProduction, onProduction: onDev}[environment]
			try("another environment", stale, func(v map[string]any) { v["environment"] = other })
			try("an unknown environment", invalid, func(v map[string]any) { v["environment"] = "Stage" })
			try("other work", stale, func(v map[string]any) { v["digest"] = "other" })
			try("an earlier revision", stale, func(v map[string]any) { v["revision"] = 0 })
			try("no check", invalid, func(v map[string]any) { v["checks"] = []string{} })
			try("a check without words", invalid, func(v map[string]any) { v["checks"] = []string{" \u200b\n"} })
			try("too many checks", invalid, func(v map[string]any) { v["checks"] = slices.Repeat([]string{"It works"}, maxChecks) })
			try("a command to the agent", invalid, func(v map[string]any) { v["text"] = "Deploy it" })
			for _, now := range []string{"Stopped", "Failed", "Interrupted", "Needs you"} {
				change(d.T, d.s, func(st *state) { st.find("run").Status = now })
				try(now, stale, func(map[string]any) {})
			}
			change(d.T, d.s, func(st *state) { st.find("run").Status = status })
			change(d.T, d.s, func(st *state) { st.find("run").Queued = []queued{{ID: "q", Text: "And then"}} })
			try("a message that waits", stale, func(map[string]any) {})
			change(d.T, d.s, func(st *state) { st.find("run").Queued = nil })
			input := valid()
			d.s.hold("run")
			if err := d.give("check.start", input); !errors.Is(err, busy) {
				d.Error("during a publication", err)
			}
			d.s.release("run")
			change(d.T, d.s, func(st *state) { r := st.find("run"); r.Checkouts, r.Grants, r.Removed = nil, nil, nil })
			if err := d.give("check.start", input); !errors.Is(err, denied) {
				d.Error("a chat without files", err)
			}
			d.quiet()
		})
	}
	// Nobody else can test the work of another account.
	afterWork(t, "In review", func(d *desk) {
		digest := d.reviewed()["diff"].(git.Diff).Digest
		change(d.T, d.s, func(st *state) { st.Bindings["codex"] = "another account" })
		if err := d.give("check.start", map[string]any{"environment": onDev, "digest": digest, "checks": []string{"It works"}}); !errors.Is(err, denied) {
			d.Error(err)
		}
		d.quiet()
	})
}

// A criterion of a ticket can consist of characters that nobody sees.
func TestACriterionWithoutWordsIsNoCheck(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		input := map[string]any{"environment": onDev, "digest": d.reviewed()["diff"].(git.Diff).Digest, "checks": []string{" \u200b\n", "Retries stop"}}
		if err := d.give("check.start", input); err != nil {
			d.Fatal(err)
		}
		d.begun()
		if v := d.page().Tests[onDev].Checks; len(v) != 2 || v[1].Title != "Retries stop" {
			d.Error(v)
		}
		d.stopTest()
	})
}

// Merges from before a run could go on after them left no commit. A check needs none, and
// new work shows all of the earlier one again.
func TestACheckLeavesAnOldMergeAlone(t *testing.T) {
	afterWork(t, "Merged", func(d *desk) {
		change(d.T, d.s, func(st *state) { st.find("run").Checkouts[0].Merged = true })
		d.check(onProduction, "Error rates stay low")
		d.finish()
		if r := storedRun(d.T, d.s); r.Status != "Merged" || !r.Checkouts[0].Merged {
			d.Error(r.Status, r.Checkouts)
		}
		if err := d.do("run.send", command{Text: "Go on", DraftID: "run", DraftRevision: 3}); err != nil {
			d.Fatal(err)
		}
		d.turn()
		if storedRun(d.T, d.s).Checkouts[0].Merged {
			d.Error("new work counts as merged")
		}
		d.finish()
	})
}

// The agent can find that nothing is left to change, and Dev still shows whether it works.
func TestWorkWithoutChanges(t *testing.T) {
	set := reviewSet{rows: []reviewed{{checkout: checkout{ID: "api", Name: "api", Base: "main", Branch: "update/retry"}, Head: "4f2e"}}}
	r := &run{}
	if work, committed := r.finishedWork(set, onDev); !committed || !slices.Equal(work, []string{`- "api": branch "update/retry" at commit 4f2e, without changes of this run`}) {
		t.Error(work, committed)
	}
	if work, _ := r.finishedWork(set, onProduction); len(work) != 0 {
		t.Error("nothing was merged", work)
	}
}

// What nobody reported is never a success.
func TestHowATestEnds(t *testing.T) {
	good, bad := func(d *desk, req agents.Request, id string) { d.report(req, id, true, "It works.") }, func(d *desk, req agents.Request, id string) { d.report(req, id, false, "It does not.") }
	type reports []func(*desk, agents.Request, string)
	for title, c := range map[string]struct {
		reports reports
		end     func(*desk)
		state   string
		last    string
	}{
		"without a word":         {nil, (*desk).finish, blocked, "Nothing was tested. The agent did not report a result."},
		"with a missing report":  {reports{good, good}, (*desk).finish, blocked, "The Dev test did not finish. The agent did not report 1 of 3 checks."},
		"with a problem":         {reports{good, bad}, (*desk).finish, failed, "The Dev test found a problem. It does not."},
		"with two problems":      {reports{good, bad, bad}, (*desk).finish, failed, "The Dev test found 2 problems."},
		"in another environment": {reports{bad}, (*desk).finish, blocked, "Nothing was tested. It does not."},
		"with an error":          {reports{good}, func(d *desk) { d.finishWith(errors.New("lost")) }, blocked, "The Dev test did not finish. The AI app stopped with an error. Check the app and its sign-in, then try again."},
		"with a late error":      {reports{good, good, good}, func(d *desk) { d.finishWith(errors.New("lost")) }, passed, "The Dev test passed. All checks worked as expected."},
		"stopped":                {reports{good}, (*desk).stopTest, stopped, "Stopped after 1 of 3 checks."},
		"stopped at once":        {nil, (*desk).stopTest, stopped, "Stopped after 0 of 3 checks."},
		"stopped while it waits": {reports{good, func(_ *desk, req agents.Request, _ string) {
			req.Services.(*grai.Client).Held(asking("ap_one", "orders-dev", 5*time.Minute))
		}}, func(d *desk) {
			d.finish()
			d.quiet()
			d.expect("Needs you", "Test these changes on Dev.")
			d.stopTest()
		}, stopped, "The request for orders-dev still waits in GRAI. If you approve it there, it still runs."},
		"stopped with a problem": {reports{good, bad}, (*desk).stopTest, failed, "The Dev test found a problem. It does not."},
		"stopped like a run": {reports{good}, func(d *desk) {
			if err := d.do("run.stop", command{}); err != nil {
				d.Error(err)
			}
		}, stopped, "Stopped after 1 of 3 checks."},
		"without its account": {reports{good}, func(d *desk) {
			if _, err := d.s.Handle(d.Context(), "agent.disconnect", []byte(`{"id":"codex"}`)); err != nil {
				d.Error(err)
			}
		}, stopped, "Stopped after 1 of 3 checks."},
	} {
		t.Run(title, func(t *testing.T) {
			afterWork(t, "In review", func(d *desk) {
				req, ids := d.check(onDev, "Retries stop", "Older payments work")
				for i, report := range c.reports {
					report(d, req, ids[i])
				}
				c.end(d)
				p := d.expect("In review", c.last)
				if v := p.Tests[onDev]; v.State != c.state || v.Ended.IsZero() || d.s.turns["run"] != nil {
					d.Errorf("%+v", v)
				}
				if _, err := req.Found(agents.Finding{Check: ids[0], Passed: true, Text: "Late."}); !errors.Is(err, testOver) {
					d.Error("takes a late report", err)
				}
			})
		})
	}
	// GateRook itself ended.
	afterWork(t, "In review", func(d *desk) {
		req, ids := d.check(onDev, "Retries stop")
		good(d, req, ids[0])
		other := &Service{Root: d.s.Root, DB: d.s.DB, Ctx: d.Context()}
		if err := other.Recover(); err != nil {
			d.Fatal(err)
		}
		d.expect("In review", "Stopped after 1 of 2 checks.")
		d.s.turns["run"].cancel()
	})
}

func (d *desk) stopTest() {
	d.Helper()
	raw := encodeRun(d.T, map[string]any{"id": "run", "revision": storedRun(d.T, d.s).Revision})
	if _, err := d.s.Handle(d.Context(), "check.stop", raw); err != nil {
		d.Error(err)
	}
	synctest.Wait()
	if _, err := d.s.Handle(d.Context(), "check.stop", raw); !errors.Is(err, stale) {
		d.Error("stopped twice", err)
	}
}

func TestStoppingATestStopsNothingElse(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		if err := d.do("run.send", command{Text: "Go on", DraftID: "run", DraftRevision: 3}); err != nil {
			d.Fatal(err)
		}
		d.turn()
		for _, id := range []string{"run", "other"} {
			if _, err := d.s.Handle(d.Context(), "check.stop", encodeRun(d.T, map[string]any{"id": id, "revision": storedRun(d.T, d.s).Revision})); !errors.Is(err, stale) {
				d.Error(id, err)
			}
		}
		d.expect("Running", "Go on")
		d.finish()
		d.expect("In review", "")
	})
}

func TestATestWaitsForGrai(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		req, ids := d.check(onDev, "Retries stop")
		d.report(req, ids[0], true, "It is there.")
		client := req.Services.(*grai.Client)
		client.Held(asking("ap_one", "orders-dev", 5*time.Minute))
		d.finish()
		d.quiet()
		if p := d.expect("Needs you", "Test these changes on Dev."); p.Request == nil || p.Tests[onDev].State != running {
			d.Errorf("%+v", p)
		}
		// The test goes on with the same limits, and the same check still waits for its result.
		d.graiSays("ap_one", grai.Completed)
		next := d.begun()
		if !strings.HasPrefix(next.Prompt, "Go on with the test.") || next.Confirm != nil || !slices.Equal(next.Services.(*grai.Client).Environments, []string{"dev", "stage"}) {
			d.Errorf("%+v", next)
		}
		d.report(next, ids[1], true, "Order 7 stopped.")
		d.finish()
		d.expect("In review", "The Dev test passed. All checks worked as expected.")

		// A refusal ends it. Its reason stands on the result.
		req, _ = d.check(onDev, "Retries stop")
		req.Services.(*grai.Client).Held(asking("ap_two", "orders-dev", 5*time.Minute))
		d.graiSays("ap_two", grai.Rejected)
		p := d.expect("In review", "Nothing was tested. Declined in GRAI. Nothing ran on orders-dev.")
		if v := p.Tests[onDev]; v.State != blocked || v.Why != "Declined in GRAI. Nothing ran on orders-dev." || p.Request != nil {
			d.Errorf("%+v", v)
		}

		// Nobody decided in time. The developer starts the test again, so nothing asks.
		req, _ = d.check(onDev, "Retries stop")
		req.Services.(*grai.Client).Held(asking("ap_three", "orders-dev", 5*time.Minute))
		time.Sleep(5 * time.Minute)
		d.graiSays("ap_three", grai.Expired)
		d.finish()
		p = d.expect("In review", "Nothing was tested. The request for orders-dev expired before anyone decided it.")
		if len(p.Questions) != 0 || d.waits() != nil {
			d.Errorf("%+v", p.Questions)
		}
	})
}

func TestNewWordsEndATest(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		req, ids := d.check(onDev, "Retries stop")
		if err := d.do("run.send", command{Text: "And the refund?", Queue: true, DraftID: "run", DraftRevision: 3}); err != nil {
			d.Fatal(err)
		}
		d.report(req, ids[0], true, "It is there.")
		d.report(req, ids[1], true, "It stops.")
		d.finish()
		next := d.begun()
		if next.Prompt != "And the refund?" || next.Confirm == nil || next.Found != nil || next.Services.(*grai.Client).Environments != nil {
			d.Errorf("%+v", next)
		}
		p := d.expect("Running", "And the refund?")
		if v := p.Tests[onDev]; v.State != passed || p.Messages[len(p.Messages)-2].Text != "The Dev test passed. All checks worked as expected." {
			d.Errorf("%+v %+v", v, p.Messages)
		}
		if _, err := req.Found(agents.Finding{Check: ids[1], Text: "No."}); !errors.Is(err, testOver) {
			d.Error(err)
		}
		d.finish()
		d.expect("In review", "")
		if v := d.reviewed()["tested"].([]string); len(v) != 0 {
			d.Error("the result outlasts new work", v)
		}
	})
}

// What the developer answers during a test asks for no new work.
func TestAnAnswerKeepsTheResultOfATest(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		req, ids := d.check(onDev, "Retries stop")
		go req.Ask(d.Context(), []agents.Question{{ID: "q", Title: "Which shop?", Options: []string{"A", "B"}}})
		p := d.expect("Needs you", "")
		if err := d.do("run.answer", command{Answers: map[string]string{p.Questions[0].ID: "A"}}); err != nil {
			d.Fatal(err)
		}
		d.report(req, ids[0], true, "It is there.")
		d.report(req, ids[1], true, "It stops.")
		d.finish()
		d.expect("In review", "The Dev test passed. All checks worked as expected.")
		if v := d.reviewed()["tested"].([]string); !slices.Equal(v, []string{onDev}) {
			d.Error(v)
		}
	})
}

func TestTheAgentRepairsWhatItsTestFound(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		if err := d.give("check.fix", nil); !errors.Is(err, stale) {
			d.Error("nothing was tested", err)
		}
		req, ids := d.check(onDev, "Retries stop", "Older payments work")
		if err := d.give("check.fix", nil); !errors.Is(err, busy) {
			d.Error("repairs during the test", err)
		}
		d.report(req, ids[0], true, "It is there.")
		d.report(req, ids[1], false, "Order 90212 stayed pending.")
		d.finish()
		if err := d.give("check.fix", map[string]any{"text": "Deploy it"}); !errors.Is(err, invalid) {
			d.Error(err)
		}
		if err := d.give("check.fix", nil); err != nil {
			d.Fatal(err)
		}
		const words = "Fix the problem from the Dev test: Order 90212 stayed pending."
		if fix := d.begun(); !strings.HasPrefix(fix.Prompt, words+"\n") || fix.Confirm == nil || fix.Found != nil || fix.Services.(*grai.Client).Environments != nil {
			d.Errorf("%+v", fix)
		}
		if p := d.expect("Running", words); p.Tests[onDev].State != failed || !p.Tests[onDev].Fixing || !d.line().Fixing {
			d.Errorf("%+v", p.Tests)
		}
		if st, _, err := d.s.read(); err != nil || st.Drafts["run"].Text != "a note" {
			d.Error("lost the draft", err)
		}
		// The agent may still ask in GRAI and go on.
		if err := d.do("run.stop", command{}); err != nil {
			d.Fatal(err)
		}
		if p := d.expect("Stopped", words); p.Tests[onDev].State != failed || p.Tests[onDev].Fixing {
			d.Errorf("%+v", p.Tests)
		}
		if err := d.give("check.fix", nil); err != nil {
			d.Fatal(err)
		}
		d.begun()
		d.finish()
		if p := d.expect("In review", words); p.Tests[onDev].Fixing {
			d.Errorf("%+v", p.Tests)
		}
		if v := d.reviewed()["tested"].([]string); len(v) != 0 {
			d.Error("the repaired work passes without a test", v)
		}

		req, ids = d.check(onDev, "Retries stop", "Older payments work")
		d.report(req, ids[0], true, "It is there.")
		d.report(req, ids[1], false, "Order 7 stayed pending.")
		d.report(req, ids[2], false, "Order 8 is lost.")
		d.finish()
		if err := d.give("check.fix", nil); err != nil {
			d.Fatal(err)
		}
		if fix := d.begun(); !strings.HasPrefix(fix.Prompt, "Fix the problems from the Dev test:\n- Retries stop: Order 7 stayed pending.\n- Older payments work: Order 8 is lost.\n") {
			d.Error(fix.Prompt)
		}
	})
}

// A Codex conversation keeps the tools that it began with.
func TestASessionWithoutTheToolIsReplaced(t *testing.T) {
	afterWork(t, "In review", func(d *desk) {
		change(d.T, d.s, func(st *state) { r := st.find("run"); r.Session, r.Tokens = "from an earlier version", 40 })
		req, ids := d.check(onDev, "Retries stop")
		if req.Session != "" || !strings.Contains(req.Prompt, `{"from":"codex","text":"Done."}`) {
			d.Errorf("%q %s", req.Session, req.Prompt)
		}
		d.report(req, ids[0], true, "It is there.")
		d.finish()
		req, _ = d.check(onDev, "Retries stop")
		if r := storedRun(d.T, d.s); req.Session != "opaque" || strings.Contains(req.Prompt, "Done.") || r.left()["codex"] != 40 {
			d.Errorf("%q %s", req.Session, req.Prompt)
		}
		d.stopTest()
	})
}

// The result belongs to the content. A commit of GateRook keeps it, and nothing else does.
func TestATestIsAboutTheExactWork(t *testing.T) {
	gittest.Full(t)
	s := runWorkspace(t)
	r, _, _ := changedRun(t, s)
	review := func() map[string]any {
		t.Helper()
		v, err := s.review(t.Context(), "review.diff", encodeRun(t, map[string]any{"id": r.ID}))
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)
	}
	tested := func() bool { return len(review()["tested"].([]string)) > 0 }
	file := filepath.Join(r.directories()[0], "later")
	passTest(t, s, r.ID)
	if !tested() {
		t.Fatal("not about this work")
	}
	if err := os.WriteFile(file, []byte("one"), 0600); err != nil {
		t.Fatal(err)
	}
	if tested() {
		t.Fatal("about a file that came later")
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if !tested() {
		t.Fatal("not about the same work any more")
	}

	st, _, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	entry := st.find(r.ID)
	before, err := inspectSet(t.Context(), st, entry, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.review(t.Context(), "review.commit", encodeRun(t, map[string]any{"id": r.ID, "digest": review()["diff"].(git.Diff).Digest, "title": "Work"})); err != nil {
		t.Fatal(err)
	}
	if !tested() {
		t.Fatal("a commit takes the result back")
	}
	// Somebody changes a file between the commit and the look at it.
	if err := os.WriteFile(file, []byte("one"), 0600); err != nil {
		t.Fatal(err)
	}
	after, err := inspectSet(t.Context(), st, entry, "")
	if err != nil {
		t.Fatal(err)
	}
	entry.keepTests(before, after, after.rows[0].Head)
	if entry.Tests[onDev].Digest != before.digest {
		t.Fatal("the result covers a file that nobody tested")
	}
	if _, err := s.review(t.Context(), "review.commit", encodeRun(t, map[string]any{"id": r.ID, "digest": review()["diff"].(git.Diff).Digest, "title": "Later"})); err != nil {
		t.Fatal(err)
	}
	if tested() {
		t.Fatal("a commit brings an old result back")
	}
	if text, committed := stored(t, s, r.ID).finishedWork(after, onDev); committed || len(text) != 1 || !strings.Contains(text[0], "changes that are not committed") {
		t.Fatal(text, committed)
	}
}
