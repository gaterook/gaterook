package agents

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestAPlanOfAReleaseIsReadByAPerson(t *testing.T) {
	var got []ReleasePlan
	req := Request{Directories: []string{"/a", "/b"}, Release: func(p ReleasePlan) error { got = append(got, p); return nil }}
	plan := func(edit func(fields)) (string, error) {
		p := fields{"before": "2.13.2", "version": "2.14.0", "notes": []string{"Orders load faster."}, "changes": []fields{{"title": "Paginate the orders", "ref": "ORD-470", "look": "Clients get\nother answers"}},
			"todo": []fields{{"title": "Set SYNC_TIMEOUT_MS", "why": "Dev has it."}}, "checks": []fields{{"title": "The tests pass", "result": "412 passed"}},
			"steps": []fields{{"title": "Tag it", "root": 0, "command": "git tag v2.14.0 && git push origin v2.14.0"}}, "back": []fields{{"title": "Deploy 2.13.2", "root": 1, "command": "gh workflow run deploy.yml --ref v2.13.2"}}}
		edit(p)
		raw, _ := json.Marshal(p)
		result, err := invokeTool(t.Context(), req, nil, ReleaseTool, raw)
		return result.Text, err
	}
	if text, err := plan(func(fields) {}); err != nil || !strings.Contains(text, "Recorded") {
		t.Fatal(text, err)
	}
	if p := got[0]; p.Changes[0].Look != "Clients get other answers" || p.Steps[0].Command != "git tag v2.14.0 && git push origin v2.14.0" || p.Back[0].Root != 1 {
		t.Fatalf("%+v", p)
	}
	if _, err := plan(func(p fields) { p["steps"], p["question"] = []fields{}, "How is Web released?" }); err != nil {
		t.Fatal("a question needs no steps", err)
	}
	step := func(command string, root int) func(fields) {
		return func(p fields) {
			p["steps"] = []fields{{"title": "Tag it", "root": root, "command": command}}
		}
	}
	for name, edit := range map[string]func(fields){
		"no way to release":        func(p fields) { p["steps"] = []fields{} },
		"no changes":               func(p fields) { p["changes"] = []fields{} },
		"no version":               func(p fields) { p["version"] = " " },
		"an unknown field":         func(p fields) { p["confirmed"] = true },
		"two lines in one command": step("git tag v1\nrm -r ~", 0),
		"a hidden character":       step("git tag v1 \u202e", 0),
		"a wide space":             step("git tag\u2003v1", 0),
		"an empty command":         step("  ", 0),
		"another folder":           step("git tag v1", 2),
	} {
		if text, err := plan(edit); err == nil {
			t.Error(name, text)
		}
	}
	if len(got) != 2 {
		t.Error("a refused plan was recorded")
	}
	req.Release = nil
	if _, err := plan(func(fields) {}); err == nil {
		t.Error("took a plan outside of a release")
	}
}

func TestOnlyAReleaseIsOfferedItsTool(t *testing.T) {
	has := func(req Request) bool {
		return slices.ContainsFunc(req.offered(1), func(f fields) bool { return f["name"] == ReleaseTool })
	}
	if has(Request{}) || !has(Request{Release: func(ReleasePlan) error { return nil }}) {
		t.Fatal("wrong offer")
	}
}

func TestAStepOfARelease(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	dir, private := temp(t), temp(t)
	if err := os.WriteFile(filepath.Join(private, "key"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if out, err := RunStep(t.Context(), []string{private}, dir, "pwd; echo done > out"); err != nil || !strings.Contains(out, dir) {
		t.Fatal(out, err)
	}
	if out, err := RunStep(t.Context(), []string{private}, dir, "echo no network; exit 4"); err == nil || err.Error() != "exit code 4" || !strings.Contains(out, "no network") {
		t.Fatal(out, err)
	}
	if out, err := RunStep(t.Context(), []string{private}, dir, "cat "+filepath.Join(private, "key")); err == nil || strings.Contains(out, "private\n") {
		t.Fatal("read the data of GateRook", out)
	}
	if _, err := RunStep(t.Context(), []string{private}, dir, "true\ntrue"); err == nil {
		t.Fatal("took two lines")
	}
	if _, err := RunStep(t.Context(), nil, dir, "true"); err == nil {
		t.Fatal("ran without knowing what is private")
	}
	// A command that cannot start ends the release, and not GateRook.
	if _, err := RunStep(t.Context(), []string{private}, filepath.Join(dir, "gone"), "true"); err == nil {
		t.Fatal("ran nowhere")
	}
}
