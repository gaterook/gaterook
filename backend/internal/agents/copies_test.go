package agents

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// workshop gives GateRook a new folder for its own copies.
func workshop(t *testing.T) string {
	t.Helper()
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("GateRook keeps these programs on Macs with Apple silicon")
	}
	before := programs.Dir
	programs.Dir = filepath.Join(temp(t), "tools")
	t.Cleanup(func() { programs.Dir = before })
	return programs.Dir
}

func TestTheOwnCopyIsTheFirstChoice(t *testing.T) {
	workshop(t)
	for id := range ownPrograms {
		d, program, err := build(id)
		if err != nil {
			t.Fatal(id, err)
		}
		computer := onComputer(id)
		old := filepath.Join(programs.Dir, ownPrograms[id].name+"-9999.1.1")
		for _, dir := range []string{old, d.Folder(ownPrograms[id].name)} {
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
		}
		// An earlier copy never comes before a program that the developer keeps up to date.
		list := candidates(id)
		if last := len(computer) + 1; len(computer) == 0 || len(list) <= last || list[0] != program || !slices.Equal(list[1:last], computer) || !strings.HasPrefix(list[last], old+"/") {
			t.Error(id, "in the wrong order", list)
		}
		locations.Store(choice(id), "/chosen")
		if list := candidates(id); !slices.Equal(list, []string{"/chosen"}) {
			t.Error(id, "the choice of the developer does not count", list)
		}
		locations.Delete(choice(id))
	}
}

func TestOnlyAMissingOrOtherProgramIsOffered(t *testing.T) {
	workshop(t)
	d, _, err := build("cursor")
	if err != nil {
		t.Fatal(err)
	}
	for title, c := range map[string]struct {
		app     App
		offered bool
	}{
		"no program":                  {App{ID: "cursor", Desktop: true, RunnerIssue: "missing"}, true},
		"a program without signature": {App{ID: claudeID, Desktop: true, RunnerIssue: "unverified"}, true},
		"another version":             {App{ID: "antigravity", Desktop: true, Version: "1.7.0", Ready: true}, true},
		"no desktop app":              {App{ID: "cursor", RunnerIssue: "missing"}, false},
		"no Codex at all":             {App{ID: "codex"}, true},
		"a Codex of no use":           {App{ID: "codex", Installed: true, RunnerIssue: "protocol", Reason: otherCodex.Error()}, true},
		"a Codex without a sign-in":   {App{ID: "codex", Installed: true, CanSignIn: true}, false},
		"this very build":             {App{ID: "cursor", Desktop: true, Version: d.Version, Ready: true}, false},
		"a version nobody knows":      {App{ID: claudeID, Desktop: true, CanSignIn: true}, false},
	} {
		got := c.app.withOffer(t.Context())
		if (got.Install != nil) != c.offered {
			t.Error(title, got.Install)
		}
		if missing := c.app.RunnerIssue != "" || c.app.ID == "codex"; c.offered && missing != strings.Contains(got.Reason, "install the CLI here") {
			t.Error(title, got.Reason)
		}
	}
	programs.Dir = ""
	if got := (App{ID: "codex"}).withOffer(t.Context()); got.Install != nil {
		t.Error("offered without a place for it")
	}
}

// The programs come from this computer. Nothing is downloaded and none of them runs.
func TestKeepTheProgramsOfThisComputer(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_COPIES") != "1" {
		t.Skip("requires the AI programs that this release was tried with")
	}
	dir := workshop(t)
	for _, id := range []string{"cursor", "antigravity", claudeID, "codex", "copilot"} {
		d, program, err := build(id)
		if err != nil {
			t.Fatal(id, err)
		}
		start := time.Now()
		if err := Keep(t.Context(), id); err != nil {
			t.Log(id, d.Version, "is not on this computer")
			continue
		}
		t.Log(id, d.Version, "kept in", time.Since(start).Round(time.Millisecond))
		start = time.Now()
		if err := Keep(t.Context(), id); err != nil || candidates(id)[0] != program || !signed(t.Context(), id, program) {
			t.Error(id, "is not used", err)
		}
		t.Log(id, "known in", time.Since(start).Round(time.Millisecond/10))
		if id == "cursor" {
			if exe, issue := providers[id].findRunner(t.Context()); issue != "" || exe != filepath.Join(filepath.Dir(program), "node") {
				t.Error("Cursor starts from another folder", exe, issue)
			}
		}
		// A damaged copy is not used, and the next start replaces it.
		flipped(t, program)
		if signed(t.Context(), id, program) {
			t.Error(id, "damaged and used")
		}
		if err := Keep(t.Context(), id); err != nil || !signed(t.Context(), id, program) {
			t.Error(id, "stays damaged", err)
		}
		// Whoever asks for the tested build wants it in place of a program located before.
		locations.Store(choice(id), "/chosen")
		if err := Install(t.Context(), id); err != nil || candidates(id)[0] != program {
			t.Error(id, "still uses the located program", err)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "preparing-") || strings.HasPrefix(e.Name(), "archive-") {
			t.Error("left", e.Name())
		}
	}

	// Another build that the vendor has signed as well is not the one of this release.
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	others, _ := filepath.Glob(filepath.Join(home, ".local/share/claude/versions/2.*"))
	d, _, _ := build(claudeID)
	others = slices.DeleteFunc(others, func(path string) bool { return filepath.Base(path) == d.Version })
	if len(others) == 0 {
		t.Log("no other version of Claude Code to refuse")
		return
	}
	programs.Dir = filepath.Join(temp(t), "tools")
	t.Setenv("HOME", temp(t))
	bin := filepath.Join(os.Getenv("HOME"), ".local", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	cloned(t, others[0], filepath.Join(bin, "claude"))
	if !verifiedClaudeCLI(t.Context(), filepath.Join(bin, "claude")) {
		t.Fatal("the other version is not signed")
	}
	if err := Keep(t.Context(), claudeID); !errors.Is(err, unavailable) {
		t.Error("took another build", err)
	}
	if left, _ := os.ReadDir(programs.Dir); len(left) != 0 {
		t.Error("left something", left)
	}
}

func TestRefreshLeavesNoOldCopies(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_COPIES") != "1" {
		t.Skip("requires the AI programs that this release was tried with")
	}
	dir := workshop(t)
	old := filepath.Join(dir, "claude-2.0.1")
	if err := os.MkdirAll(old, 0700); err != nil {
		t.Fatal(err)
	}
	Refresh(t.Context(), []string{claudeID})
	_, program, _ := build(claudeID)
	if !existing(program) || !existing(old) {
		t.Fatal("a turn can still use the old copy")
	}
	Refresh(t.Context(), []string{claudeID})
	if !existing(program) || existing(old) {
		t.Error("the old copy stays")
	}
}

// Set the variable to the apps to try, such as "cursor,codex". It downloads some
// hundred megabytes from the vendors.
func TestInstallFromTheVendors(t *testing.T) {
	list := os.Getenv("GATEROOK_TEST_DOWNLOADS")
	if list == "" {
		t.Skip("downloads the AI programs from their vendors")
	}
	workshop(t)
	for id := range strings.SplitSeq(list, ",") {
		t.Run(id, func(t *testing.T) {
			d, program, err := build(id)
			if err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			if err := Install(t.Context(), id); err != nil {
				t.Fatal(err)
			}
			if candidates(id)[0] != program || !signed(t.Context(), id, program) || !existing(agreed(id)) {
				t.Fatal("the download is not used")
			}
			t.Logf("%s: %d MB in %v", d.Version, d.Size/1e6, time.Since(start).Round(time.Second))
		})
	}
}
