package agents

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// GateRook keeps a copy of its own of every AI program, in the build that it was
// tried with. The program of the developer updates itself. After that it can talk
// to GateRook in another way, or the build that GateRook needs is gone. The copies
// use the same sign-in, and the program of the developer stays as it is.

// ownPrograms names the folder of each copy and the program in it.
var ownPrograms = map[string]struct{ name, program string }{
	"codex":       {"codex", "bin/codex"},
	claudeID:      {"claude", "claude"},
	"cursor":      {"cursor", "cursor-agent"},
	"antigravity": {"agy", "antigravity"},
	"copilot":     {"copilot", "copilot"},
}

// build is the one that this release was tried with, and where GateRook keeps it.
func build(id string) (d programs.Download, program string, err error) {
	k := ownPrograms[id]
	d, err = programs.Offer(k.name)
	return d, filepath.Join(d.Folder(k.name), filepath.FromSlash(k.program)), err
}

// choice names the program that the developer located by hand.
func choice(id string) string {
	if id == "codex" {
		return id
	}
	return id + ":executable"
}

// candidates lists where the program of an app can be: at the place that the
// developer chose, or in GateRook's copy and then on this computer. An earlier copy
// comes last, because it can be older than what this release works with.
func candidates(id string) []string {
	if chosen, ok := locations.Load(choice(id)); ok {
		return []string{chosen.(string)}
	}
	var list []string
	if _, program, err := build(id); err == nil {
		list = append(list, program)
	}
	list = append(list, onComputer(id)...)
	for _, dir := range programs.Copies(ownPrograms[id].name) {
		list = append(list, filepath.Join(dir, filepath.FromSlash(ownPrograms[id].program)))
	}
	return list
}

// onComputer lists the places where the installers of the vendors put a program.
func onComputer(id string) []string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || runtime.GOOS != "darwin" {
		return nil
	}
	places := func(name string) []string {
		return []string{filepath.Join(home, ".local", "bin", name), filepath.Join("/opt/homebrew/bin", name), filepath.Join("/usr/local/bin", name)}
	}
	switch id {
	case "codex":
		return []string{filepath.Join(home, ".local", "bin", "codex"), "/Applications/Codex.app/Contents/Resources/codex"}
	case claudeID:
		return places("claude")
	case "cursor":
		return append(places("cursor-agent"), filepath.Join(home, ".local", "share", "cursor-agent", "versions", providers[id].version, "cursor-agent"))
	case "copilot":
		list := places("copilot")
		for _, base := range []string{"/opt/homebrew", "/usr/local", filepath.Join(home, ".local")} {
			modules := filepath.Join(base, "lib/node_modules/@github")
			list = append(list, filepath.Join(modules, "copilot/node_modules/@github", "copilot-darwin-"+runtime.GOARCH, "copilot"), filepath.Join(modules, "copilot-darwin-"+runtime.GOARCH, "copilot"))
		}
		return list
	}
	if p, ok := providers[id]; ok {
		return places(p.binary)
	}
	return nil
}

// earlier lists the versions that the installers of the vendors keep beside the
// one in use. The build of this release can be one of them.
func earlier(id, version string) []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	switch id {
	case "codex":
		return []string{filepath.Join(home, ".codex", "packages", "standalone", "releases", version+"-aarch64-apple-darwin", "bin", "codex")}
	case claudeID:
		return []string{filepath.Join(home, ".local", "share", "claude", "versions", version)}
	}
	return nil
}

// signed tells whether the vendor of an app signed the program at a path, and
// whether everything that it needs is beside it.
func signed(ctx context.Context, id, path string) bool {
	switch id {
	case "codex":
		exe, err := verifyBinary(ctx, []string{path})
		if err == nil {
			_, err = codexHost(ctx, exe)
		}
		return err == nil
	case claudeID:
		return verifiedClaudeCLI(ctx, path)
	}
	_, ok := providers[id].verifyRunner(ctx, path)
	return ok
}

// whole tells whether a folder has exactly what the vendor published.
func whole(id string, d programs.Download) func(context.Context, string) bool {
	return func(ctx context.Context, dir string) bool {
		// The package of Cursor has a fingerprint, which verifyRunner compares.
		return (id == "cursor" || d.Holds(ctx, dir)) && signed(ctx, id, filepath.Join(dir, filepath.FromSlash(ownPrograms[id].program)))
	}
}

// withOffer names the build that the developer can download for an app. There is
// none once GateRook has its copy, nor while the program that it found is this
// build, because Keep makes the copy from that.
func (app App) withOffer(ctx context.Context) App {
	missing := app.RunnerIssue != "" || app.ID == "codex" && !app.Installed
	if app.ID != "codex" && !app.Desktop || !missing && app.Version == "" {
		return app
	}
	d, program, err := build(app.ID)
	if err != nil || app.Version == d.Version || signed(ctx, app.ID, program) {
		return app
	}
	if app.Install = &d; missing {
		app.Reason = "To run tasks, install the CLI here or locate it on this computer."
	}
	return app
}

// Keep makes GateRook's copy of a program from the one on this computer, if that
// is the build of this release. It downloads nothing.
func Keep(ctx context.Context, id string) error {
	d, program, err := build(id)
	if err != nil || signed(ctx, id, program) {
		return err
	}
	for _, path := range append(onComputer(id), earlier(id, d.Version)...) {
		exe, err := filepath.EvalSymlinks(path)
		if err != nil || !signed(ctx, id, exe) {
			continue
		}
		fill := func(ctx context.Context, dir string) error { return clone(ctx, id, exe, dir) }
		if err := d.Place(ctx, ownPrograms[id].name, fill, whole(id, d)); err == nil {
			warm(ctx, id, program)
			return nil
		}
	}
	return unavailable
}

// Install downloads GateRook's copy of a program after the developer asked for it.
// It takes the place of a program that the developer located before.
func Install(ctx context.Context, id string) error {
	d, program, err := build(id)
	if err != nil {
		return err
	}
	complete := whole(id, d)
	check := func(ctx context.Context, dir string) bool { return complete(ctx, dir) && notarized(ctx, id, dir) }
	if err := d.Place(ctx, ownPrograms[id].name, d.Fetch, check); err != nil {
		return err
	}
	locations.Delete(choice(id))
	warm(ctx, id, program)
	return os.WriteFile(agreed(id), nil, 0600)
}

// notarized asks Apple about the programs of a download.
func notarized(ctx context.Context, id, dir string) bool {
	program := filepath.Join(dir, filepath.FromSlash(ownPrograms[id].program))
	list := []string{program}
	switch id {
	case "codex":
		list = append(list, filepath.Join(filepath.Dir(program), codexHostName))
	case "cursor":
		list = []string{filepath.Join(dir, "node")}
	}
	for _, path := range list {
		check := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "--check-notarization", "-R=notarized", path)
		check.Env = []string{"PATH=/usr/bin:/bin"}
		if check.Run() != nil {
			return false
		}
	}
	return true
}

// warm starts a new copy once, without an account and without a network. macOS
// examines a program for some seconds when it runs for the first time, and no
// message of the developer has to wait for that.
func warm(ctx context.Context, id, program string) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	root, err := os.MkdirTemp("", "gaterook-first-")
	if err != nil {
		return
	}
	defer os.RemoveAll(root)
	root, err = filepath.EvalSymlinks(root)
	home, work := filepath.Join(root, "home"), filepath.Join(root, "work")
	if err != nil || os.Mkdir(home, 0700) != nil || os.Mkdir(work, 0700) != nil {
		return
	}
	args, env := []string{"--version"}, []string(nil)
	if p, ok := providers[id]; ok {
		if id == "cursor" {
			program = filepath.Join(filepath.Dir(program), "node")
		}
		args, env = p.prepare(program, home, args)
	}
	if cmd, err := managedCmd(ctx, program, home, work, nil, args, env, 0, id); err == nil {
		cmd.Run()
	}
}

// agreed is there once the developer has let GateRook download a program. Later
// releases then bring their build without another question.
func agreed(id string) string { return filepath.Join(programs.Dir, ownPrograms[id].name+".agreed") }

// Refresh brings the copies of these apps to the builds of this release. An old
// copy stays until the next start, because a turn can still use it.
func Refresh(ctx context.Context, ids []string) {
	for _, id := range ids {
		d, program, err := build(id)
		if err != nil || ctx.Err() != nil {
			continue
		}
		if signed(ctx, id, program) {
			for _, dir := range programs.Copies(ownPrograms[id].name) {
				if dir != d.Folder(ownPrograms[id].name) {
					os.RemoveAll(dir)
				}
			}
			continue
		}
		if err := Keep(ctx, id); err == nil || !existing(agreed(id)) {
			continue
		}
		Install(ctx, id)
	}
}

// clone copies a program into a folder. On the disk of a Mac both share their
// contents, so the copy takes no room before one of the two changes.
func clone(ctx context.Context, id, exe, dir string) error {
	copied := func(from, to string) error {
		cmd := exec.CommandContext(ctx, "/bin/cp", "-cR", from, to)
		cmd.Env = []string{"PATH=/usr/bin:/bin"}
		return cmd.Run()
	}
	if id == "cursor" {
		if err := copied(filepath.Dir(exe)+"/.", dir); err != nil {
			return err
		}
		// Cursor notes there which of its processes run.
		return os.RemoveAll(filepath.Join(dir, ".running"))
	}
	program := filepath.Join(dir, filepath.FromSlash(ownPrograms[id].program))
	if err := os.MkdirAll(filepath.Dir(program), 0700); err != nil {
		return err
	}
	if id == "codex" {
		if err := copied(filepath.Join(filepath.Dir(exe), codexHostName), filepath.Join(filepath.Dir(program), codexHostName)); err != nil {
			return err
		}
	}
	return copied(exe, program)
}
