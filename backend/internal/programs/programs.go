// Package programs finds git and gh on this computer. Where one of them is
// missing, it installs a copy that only GateRook uses.
package programs

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"iter"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Program is a copy of git or gh that GateRook can start.
type Program struct {
	Path string
	// What this copy needs to run from its own folder.
	Env []string
	// Own is true for a copy that GateRook installed.
	Own     bool
	version version
}

type version struct{ major, minor int }

func (v version) before(o version) bool {
	return v.major < o.major || v.major == o.major && v.minor < o.minor
}

// Since tells whether this copy has a version or a later one.
func (p Program) Since(major, minor int) bool { return !p.version.before(version{major, minor}) }

var (
	// Dir holds the copies that GateRook installed. The core sets it when it
	// starts. Without it only the programs of this computer count.
	Dir string
	// Places lists the folders where installers put programs, in the order in
	// which a terminal looks. Tests replace it.
	Places = places

	// Git merges without touching a checkout since 2.38. The GitHub CLI keeps
	// each account under its host since 2.40.
	required = map[string]version{"git": {2, 38}, "gh": {2, 40}}
	missing  = map[string]error{"git": errors.New("GIT_REQUIRED"), "gh": errors.New("GITHUB_CLI_REQUIRED")}
	reported = regexp.MustCompile(`^(?:git|gh) version (\d{1,4})\.(\d{1,4})\b`)
	// The version of each program that ran, by its path and the state of its file.
	versions sync.Map
)

func places() []string {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "darwin":
		// Apple's own copy comes last. /usr/bin/git only leads to it, and opens
		// an installer when Apple's tools are not there.
		return []string{
			"/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin",
			filepath.Join(home, ".local", "bin"), filepath.Join(home, ".nix-profile", "bin"), "/run/current-system/sw/bin",
			"/var/db/xcode_select_link/usr/bin", "/Applications/Xcode.app/Contents/Developer/usr/bin", "/Library/Developer/CommandLineTools/usr/bin",
		}
	case "windows":
		return []string{
			`C:\Program Files\Git\cmd`, filepath.Join(home, "AppData", "Local", "Programs", "Git", "cmd"),
			`C:\Program Files\GitHub CLI`, filepath.Join(home, "scoop", "shims"),
		}
	}
	return []string{"/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin", filepath.Join(home, ".local", "bin"), "/run/current-system/sw/bin"}
}

func file(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

// All yields the copies of a program that are new enough. The ones of this
// computer come before those of GateRook.
func All(ctx context.Context, name string) iter.Seq[Program] {
	return func(yield func(Program) bool) {
		for _, dir := range Places() {
			p := Program{Path: filepath.Join(dir, file(name))}
			if filepath.IsAbs(dir) && p.usable(ctx, name) && !yield(p) {
				return
			}
		}
		for _, dir := range installed(name) {
			p := own(name, dir)
			if p.usable(ctx, name) && !yield(p) {
				return
			}
		}
	}
}

// First returns the copy of a program to start. The error names a missing one.
func First(ctx context.Context, name string) (Program, error) {
	for p := range All(ctx, name) {
		return p, nil
	}
	if ctx.Err() != nil {
		return Program{}, ctx.Err()
	}
	return Program{}, missing[name]
}

// Missing is the error of First for a program that is not there.
func Missing(name string) error { return missing[name] }

// Copies lists the folders of GateRook's own copies of a program. The build of
// this release comes first.
func Copies(name string) []string {
	list := installed(name)
	if d, err := Offer(name); err == nil {
		if i := slices.Index(list, d.Folder(name)); i > 0 {
			current := list[i]
			list = slices.Insert(slices.Delete(list, i, i+1), 0, current)
		}
	}
	return list
}

// installed lists the folders of GateRook's own copies, the newest first.
func installed(name string) []string {
	if Dir == "" {
		return nil
	}
	list := []string{}
	entries, _ := os.ReadDir(Dir)
	for _, e := range entries {
		if of(name, e.Name()) != (version{}) && e.IsDir() {
			list = append(list, filepath.Join(Dir, e.Name()))
		}
	}
	slices.SortFunc(list, func(a, b string) int {
		x, y := of(name, filepath.Base(a)), of(name, filepath.Base(b))
		return cmp.Or(cmp.Compare(y.major, x.major), cmp.Compare(y.minor, x.minor), cmp.Compare(b, a))
	})
	return list
}

// of reads the version from the name of a folder with an own copy.
func of(name, folder string) (v version) {
	if rest, ok := strings.CutPrefix(folder, name+"-"); ok {
		fmt.Sscanf(rest, "%d.%d", &v.major, &v.minor)
	}
	return v
}

// Account is where GateRook's own copy of the GitHub CLI keeps who signed in. It
// never reads or changes the settings of another copy. The tokens themselves are
// in the keychain under names that all copies use, so a sign-in here can end the
// one of a copy that GateRook did not take.
func Account() string { return filepath.Join(Dir, "gh-account") }

func own(name, dir string) Program {
	p := Program{Path: filepath.Join(dir, "bin", file(name)), Own: true}
	if name == "gh" {
		p.Env = []string{"GH_CONFIG_DIR=" + Account()}
		return p
	}
	p.Env = []string{
		"GIT_EXEC_PATH=" + filepath.Join(dir, "libexec", "git-core"),
		"GIT_TEMPLATE_DIR=" + filepath.Join(dir, "share", "git-core", "templates"),
		"GIT_CONFIG_SYSTEM=" + filepath.Join(dir, "etc", "gitconfig"),
	}
	return p
}

// usable tells whether a program is there, not everybody can replace it and it
// is new enough. It runs once to say its version, and again only after its file
// changed.
func (p *Program) usable(ctx context.Context, name string) bool {
	st, err := os.Stat(p.Path)
	if err != nil || !st.Mode().IsRegular() || runtime.GOOS != "windows" && (st.Mode().Perm()&0o111 == 0 || st.Mode().Perm()&0o002 != 0) {
		return false
	}
	key := fmt.Sprintf("%s\x00%d\x00%d", p.Path, st.Size(), st.ModTime().UnixNano())
	if known, ok := versions.Load(key); ok {
		p.version = known.(version)
		return !p.version.before(required[name])
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := p.Command(ctx, "--version").Output()
	if err != nil {
		return false
	}
	parts := reported.FindStringSubmatch(string(out))
	if parts == nil {
		return false
	}
	major, _ := strconv.Atoi(parts[1])
	minor, _ := strconv.Atoi(parts[2])
	p.version = version{major, minor}
	versions.Store(key, p.version)
	return !p.version.before(required[name])
}

// Command prepares a call. The program learns where the person's folder is and
// where to look for others, and nothing else from GateRook's own process. It keeps
// what macOS allows GateRook, because a project can lie in a folder that macOS
// protects. So no call may start a program that a project names.
func (p Program) Command(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, p.Path, args...)
	home, _ := os.UserHomeDir()
	cmd.Dir = home
	dir := filepath.Dir(p.Path)
	if runtime.GOOS == "windows" {
		root, data := os.Getenv("SystemRoot"), filepath.Join(home, "AppData")
		cmd.Env = []string{
			"SystemRoot=" + root, "HOME=" + home, "USERPROFILE=" + home, "APPDATA=" + filepath.Join(data, "Roaming"), "LOCALAPPDATA=" + filepath.Join(data, "Local"),
			"PATH=" + strings.Join([]string{dir, filepath.Join(root, "System32"), root}, ";"),
		}
	} else {
		cmd.Env = []string{"HOME=" + home, "LANG=C", "PATH=" + strings.Join([]string{dir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"}, ":")}
	}
	cmd.Env = append(cmd.Env, p.Env...)
	cmd.WaitDelay = time.Second
	return cmd
}
