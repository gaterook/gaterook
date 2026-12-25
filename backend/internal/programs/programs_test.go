package programs

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// script writes a stand-in that says its version and notes every start.
func script(t *testing.T, dir, name, says string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\necho start >> '"+path+".log'\necho '"+says+"'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func starts(path string) int {
	log, _ := os.ReadFile(path + ".log")
	return strings.Count(string(log), "start")
}

// computer replaces the programs of this computer with folders of the test.
func computer(t *testing.T, folders ...string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("The stand-ins are shell scripts.")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	list := []string{}
	for _, name := range folders {
		list = append(list, filepath.Join(root, name))
	}
	before, dir := Places, Dir
	Places, Dir = func() []string { return list }, filepath.Join(root, "own")
	t.Cleanup(func() { Places, Dir = before, dir })
	return root
}

func TestTheFirstCopyThatIsNewEnough(t *testing.T) {
	root := computer(t, "one", "two", "three")
	old := script(t, filepath.Join(root, "one"), "git", "git version 2.23.0")
	good := script(t, filepath.Join(root, "two"), "git", "git version 2.54.0 (Apple Git-157)")
	script(t, filepath.Join(root, "three"), "git", "git version 2.56.0")
	for range 3 {
		if p, err := First(t.Context(), "git"); err != nil || p.Path != good || p.Own {
			t.Fatal(p, err)
		}
	}
	if starts(old) != 1 || starts(good) != 1 {
		t.Fatal("a program says its version once", starts(old), starts(good))
	}
	if p, err := First(t.Context(), "git"); err != nil || !p.Since(2, 54) || !p.Since(1, 90) || p.Since(2, 55) || p.Since(3, 0) {
		t.Fatal("the version of a copy", p, err)
	}
	// Everybody on this computer could replace it.
	if err := os.Chmod(good, 0777); err != nil {
		t.Fatal(err)
	}
	if p, err := First(t.Context(), "git"); err != nil || p.Path != filepath.Join(root, "three", "git") {
		t.Fatal(p, err)
	}
	// An update of the old copy counts at once.
	script(t, filepath.Join(root, "one"), "git", "git version 2.57.0")
	if p, err := First(t.Context(), "git"); err != nil || p.Path != old {
		t.Fatal(p, err)
	}
}

func TestAMissingProgramIsNamed(t *testing.T) {
	root := computer(t, "bin")
	script(t, filepath.Join(root, "bin"), "gh", "gh version 2.39.1 (2023-11-14)")
	for name, want := range map[string]string{"git": "GIT_REQUIRED", "gh": "GITHUB_CLI_REQUIRED"} {
		if _, err := First(t.Context(), name); err == nil || err.Error() != want {
			t.Fatal(name, err)
		}
	}
	script(t, filepath.Join(root, "bin"), "git", "something else")
	if _, err := First(t.Context(), "git"); err == nil || err.Error() != "GIT_REQUIRED" {
		t.Fatal(err)
	}
	// A request that ended says nothing about the programs.
	script(t, filepath.Join(root, "bin"), "git", "git version 2.60.0")
	stopped, stop := context.WithCancel(t.Context())
	stop()
	if _, err := First(stopped, "git"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := First(t.Context(), "git"); err != nil {
		t.Fatal("remembered a check that did not run", err)
	}
}

func TestOwnCopiesComeAfterTheOnesOfTheComputer(t *testing.T) {
	root := computer(t, "bin")
	for _, v := range []string{"2.9.1", "2.100.0", "2.56.1-1"} {
		script(t, filepath.Join(Dir, "gh-"+v, "bin"), "gh", "gh version "+strings.TrimSuffix(v, "-1"))
	}
	script(t, filepath.Join(Dir, "gh-account"), "gh", "gh version 9.0.0")
	paths := func() (list []string) {
		for p := range All(t.Context(), "gh") {
			if p.Own != strings.HasPrefix(p.Path, Dir) {
				t.Fatal(p)
			}
			list = append(list, strings.TrimPrefix(p.Path, root+"/"))
		}
		return list
	}
	if got := paths(); !slices.Equal(got, []string{"own/gh-2.100.0/bin/gh", "own/gh-2.56.1-1/bin/gh"}) {
		t.Fatal(got)
	}
	script(t, filepath.Join(root, "bin"), "gh", "gh version 2.95.0 (2026-06-17)")
	if got := paths(); got[0] != "bin/gh" || len(got) != 3 {
		t.Fatal(got)
	}
}

func TestAProgramLearnsNothingAboutGateRook(t *testing.T) {
	root := computer(t, "bin")
	t.Setenv("GATEROOK_PRIVATE", "secret")
	t.Setenv("GH_TOKEN", "secret")
	path := filepath.Join(root, "bin", "gh")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\n/usr/bin/env\n"), 0700); err != nil {
		t.Fatal(err)
	}
	out, err := Program{Path: path}.Command(t.Context()).Output()
	home, _ := os.UserHomeDir()
	if err != nil || strings.Contains(string(out), "secret") || !strings.Contains(string(out), "HOME="+home+"\n") || strings.Contains(string(out), "GH_CONFIG_DIR") {
		t.Fatal(string(out), err)
	}
	mine := own("gh", filepath.Join(Dir, "gh-2.108.0"))
	mine.Path = path
	if out, err := mine.Command(t.Context()).Output(); err != nil || !strings.Contains(string(out), "GH_CONFIG_DIR="+filepath.Join(Dir, "gh-account")+"\n") {
		t.Fatal("an own copy uses the account of another one", string(out), err)
	}
}

type entry struct {
	name, link, text string
	kind             byte
	mode             int64
}

func tarball(t *testing.T, entries ...entry) []byte {
	t.Helper()
	var out bytes.Buffer
	stream := gzip.NewWriter(&out)
	list := tar.NewWriter(stream)
	for _, e := range entries {
		if e.kind == 0 {
			e.kind = tar.TypeReg
		}
		if err := list.WriteHeader(&tar.Header{Name: e.name, Linkname: e.link, Typeflag: e.kind, Mode: e.mode, Size: int64(len(e.text))}); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(list, e.text); err != nil {
			t.Fatal(err)
		}
	}
	if list.Close() != nil || stream.Close() != nil {
		t.Fatal("archive")
	}
	return out.Bytes()
}

func zipped(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var out bytes.Buffer
	list := zip.NewWriter(&out)
	for name, text := range files {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(0755)
		f, err := list.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(f, text); err != nil {
			t.Fatal(err)
		}
	}
	if list.Close() != nil {
		t.Fatal("archive")
	}
	return out.Bytes()
}

type answers func(*http.Request) (*http.Response, error)

func (a answers) RoundTrip(r *http.Request) (*http.Response, error) { return a(r) }

// published offers an archive the way GitHub does: with a redirect to its storage.
func published(t *testing.T, name, file, version, inside string, data []byte) *atomic.Int32 {
	t.Helper()
	const storage = "https://release-assets.githubusercontent.com/file"
	address := "https://github.com/example/releases/download/" + file
	hash := sha256.Sum256(data)
	key := name + "/" + runtime.GOOS + "/" + runtime.GOARCH
	before, had := downloads[key]
	downloads[key] = Download{Version: version, Source: "example.org", Size: int64(len(data)), url: address, hash: hex.EncodeToString(hash[:]), inside: inside}
	was, served := transport, &atomic.Int32{}
	transport = answers(func(r *http.Request) (*http.Response, error) {
		answer := &http.Response{StatusCode: 404, Header: http.Header{}, Body: http.NoBody, Request: r}
		switch r.URL.String() {
		case address:
			answer.StatusCode = 302
			answer.Header.Set("Location", storage)
		case storage:
			served.Add(1)
			answer.StatusCode, answer.Body = 200, io.NopCloser(bytes.NewReader(data))
		}
		return answer, nil
	})
	t.Cleanup(func() {
		transport = was
		delete(downloads, key)
		if had {
			downloads[key] = before
		}
	})
	return served
}

const says = "#!/bin/sh\necho git version 2.99.0\n"

func TestInstallGit(t *testing.T) {
	computer(t)
	served := published(t, "git", "git.tar.gz", "2.99.0-1", "", tarball(t,
		entry{name: "./", kind: tar.TypeDir, mode: 0755},
		entry{name: "./bin/git", text: says, mode: 0755},
		entry{name: "./libexec/git-core/git", link: "../../bin/git", kind: tar.TypeSymlink},
		entry{name: "./libexec/git-core/git-add", link: "./bin/git", kind: tar.TypeLink},
		entry{name: "./etc/gitconfig", text: "[core]\n", mode: 0644},
	))
	if _, err := First(t.Context(), "git"); err == nil {
		t.Fatal("found before it was installed")
	}
	var all sync.WaitGroup
	for range 4 {
		all.Go(func() {
			if err := Install(t.Context(), "git"); err != nil {
				t.Error(err)
			}
		})
	}
	all.Wait()
	if served.Load() != 1 {
		t.Fatal("downloaded again", served.Load())
	}
	p, err := First(t.Context(), "git")
	if err != nil || !p.Own || p.Path != filepath.Join(Dir, "git-2.99.0-1", "bin", "git") || len(p.Env) != 3 {
		t.Fatal(p, err)
	}
	for _, name := range []string{"libexec/git-core/git", "libexec/git-core/git-add"} {
		if text, err := os.ReadFile(filepath.Join(Dir, "git-2.99.0-1", name)); err != nil || string(text) != says {
			t.Fatal(name, err)
		}
	}
	if st, err := os.Stat(filepath.Join(Dir, "git-2.99.0-1", "etc", "gitconfig")); err != nil || st.Mode().Perm() != 0600 {
		t.Fatal("others can read it", err)
	}
	if left, _ := os.ReadDir(Dir); len(left) != 1 {
		t.Fatal("something of the download is left", left)
	}
}

func TestInstallTheGitHubTool(t *testing.T) {
	computer(t)
	published(t, "gh", "gh.zip", "2.99.0", "gh_2.99.0", zipped(t, map[string]string{
		"gh_2.99.0/bin/gh": "#!/bin/sh\necho gh version 2.99.0\n", "gh_2.99.0/LICENSE": "MIT", "elsewhere/bin/gh": "no",
	}))
	if err := Install(t.Context(), "gh"); err != nil {
		t.Fatal(err)
	}
	if p, err := First(t.Context(), "gh"); err != nil || !p.Own {
		t.Fatal(p, err)
	}
	if text, err := os.ReadFile(filepath.Join(Dir, "gh-2.99.0", "LICENSE")); err != nil || string(text) != "MIT" {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(Dir, "gh-2.99.0", "elsewhere")); err == nil {
		t.Fatal("a folder that is not the program's")
	}
}

func TestOnlyThePublishedArchiveIsInstalled(t *testing.T) {
	good := func(t *testing.T) []byte { return tarball(t, entry{name: "bin/git", text: says, mode: 0755}) }
	for name, test := range map[string]struct {
		arrange func(t *testing.T, d *Download)
		want    string
	}{
		"other content": {func(t *testing.T, d *Download) { d.hash = strings.Repeat("0", 64) }, "INTEGRITY"},
		"more content":  {func(t *testing.T, d *Download) { d.Size-- }, "INTEGRITY"},
		"a part of it":  {func(t *testing.T, d *Download) { d.Size++ }, "UNAVAILABLE"},
		"no such file":  {func(t *testing.T, d *Download) { d.url += ".old" }, "UNAVAILABLE"},
		"another host": {func(t *testing.T, d *Download) {
			transport = answers(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host != "github.com" {
					t.Error("asked", r.URL.Host)
				}
				return &http.Response{StatusCode: 302, Header: http.Header{"Location": {"https://example.org/git.tar.gz"}}, Body: http.NoBody, Request: r}, nil
			})
		}, "INTEGRITY"},
	} {
		t.Run(name, func(t *testing.T) {
			computer(t)
			published(t, "git", "git.tar.gz", "2.99.0", "", good(t))
			key := "git/" + runtime.GOOS + "/" + runtime.GOARCH
			d := downloads[key]
			test.arrange(t, &d)
			downloads[key] = d
			if err := Install(t.Context(), "git"); err == nil || err.Error() != test.want {
				t.Fatal(err)
			}
			if left, _ := os.ReadDir(Dir); len(left) != 0 {
				t.Fatal("something is left", left)
			}
		})
	}
	for name, e := range map[string]entry{
		"a path above the folder":      {name: "../outside", text: "x", mode: 0644},
		"a full path":                  {name: "/outside", text: "x", mode: 0644},
		"a link above the folder":      {name: "bin/link", link: "../../outside", kind: tar.TypeSymlink},
		"a link with a full path":      {name: "bin/link", link: "/etc/hosts", kind: tar.TypeSymlink},
		"a second name for a file":     {name: "bin/link", link: "../../own", kind: tar.TypeLink},
		"a device":                     {name: "bin/device", kind: tar.TypeChar},
		"a second file with this name": {name: "bin/git", text: "x", mode: 0755},
	} {
		t.Run(name, func(t *testing.T) {
			root := computer(t)
			published(t, "git", "git.tar.gz", "2.99.0", "", tarball(t, entry{name: "bin/git", text: says, mode: 0755}, e))
			if err := Install(t.Context(), "git"); err == nil || err.Error() != "INTEGRITY" {
				t.Fatal(err)
			}
			if left, _ := os.ReadDir(Dir); len(left) != 0 {
				t.Fatal("something is left", left)
			}
			if _, err := os.Lstat(filepath.Join(root, "outside")); err == nil {
				t.Fatal("wrote outside of the folder")
			}
		})
	}
	t.Run("a program that does not run", func(t *testing.T) {
		computer(t)
		published(t, "git", "git.tar.gz", "2.99.0", "", tarball(t, entry{name: "bin/git", text: "#!/bin/sh\nexit 1\n", mode: 0755}))
		if err := Install(t.Context(), "git"); err == nil || err.Error() != "UNAVAILABLE" {
			t.Fatal(err)
		}
		if _, err := First(t.Context(), "git"); err == nil {
			t.Fatal("it is used")
		}
	})
}

func TestRefreshFollowsTheRelease(t *testing.T) {
	computer(t)
	served := published(t, "git", "git.tar.gz", "2.99.0", "", tarball(t, entry{name: "bin/git", text: says, mode: 0755}))
	Refresh(t.Context())
	if served.Load() != 0 {
		t.Fatal("installed what nobody asked for")
	}
	old := script(t, filepath.Join(Dir, "git-2.50.0", "bin"), "git", "git version 2.50.0")
	Refresh(t.Context())
	if p, err := First(t.Context(), "git"); err != nil || p.Path != filepath.Join(Dir, "git-2.99.0", "bin", "git") {
		t.Fatal(p, err)
	}
	if _, err := os.Stat(old); err != nil {
		t.Fatal("a command can still use the old copy", err)
	}
	Refresh(t.Context())
	if _, err := os.Stat(old); err == nil || served.Load() != 1 {
		t.Fatal("the old copy stays", served.Load())
	}
}

// kept is a published file that GateRook keeps.
func kept(name, text string) part {
	hash := sha256.Sum256([]byte(text))
	return part{name, int64(len(text)), hex.EncodeToString(hash[:])}
}

func TestOnlyTheListedFilesAreKept(t *testing.T) {
	const program = "#!/bin/sh\necho agent\n"
	for name, test := range map[string]struct {
		file, inside string
		data         []byte
	}{
		"in a folder of an archive": {"agent.tgz", "package", tarball(t,
			entry{name: "package", kind: tar.TypeDir, mode: 0755}, entry{name: "package/bin/agent", text: program, mode: 0755}, entry{name: "package/README.md", text: "x", mode: 0644}, entry{name: "bin/agent", text: "other", mode: 0755})},
		"at the top of an archive": {"agent.tar.gz", "", tarball(t, entry{name: "bin/agent", text: program, mode: 0755}, entry{name: "notes", text: "x", mode: 0644})},
		"in a zip archive":         {"agent.zip", "", zipped(t, map[string]string{"bin/agent": program, "notes": "x"})},
		"as the download itself":   {"agent", "", []byte(program)},
	} {
		t.Run(name, func(t *testing.T) {
			computer(t)
			published(t, "agent", test.file, "1.2.3", test.inside, test.data)
			key := "agent/" + runtime.GOOS + "/" + runtime.GOARCH
			d := downloads[key]
			d.parts = []part{kept("bin/agent", program)}
			downloads[key] = d
			if err := d.Place(t.Context(), "agent", d.Fetch, d.Holds); err != nil {
				t.Fatal(err)
			}
			folder := filepath.Join(Dir, "agent-1.2.3")
			got, err := os.ReadFile(filepath.Join(folder, "bin", "agent"))
			st, e := os.Stat(filepath.Join(folder, "bin", "agent"))
			if err != nil || e != nil || string(got) != program || st.Mode().Perm() != 0700 {
				t.Fatal(string(got), st, err, e)
			}
			if entries, _ := os.ReadDir(folder); len(entries) != 1 {
				t.Error("kept more", entries)
			}
			if entries, _ := os.ReadDir(Dir); len(entries) != 1 {
				t.Error("left more", entries)
			}
		})
	}
}

func TestACopyAppearsWholeOrNotAtAll(t *testing.T) {
	computer(t)
	d := Download{Version: "1.2.3", parts: []part{kept("agent", "right"), kept("helper", "too")}}
	write := func(files map[string]string) func(context.Context, string) error {
		return func(_ context.Context, dir string) error {
			for name, text := range files {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0700); err != nil {
					return err
				}
			}
			return nil
		}
	}
	whole := map[string]string{"agent": "right", "helper": "too"}
	failed := errors.New("failed")
	for title, fill := range map[string]func(context.Context, string) error{
		"a part is missing":  write(map[string]string{"agent": "right"}),
		"a part is another":  write(map[string]string{"agent": "wrong", "helper": "too"}),
		"a part is longer":   write(map[string]string{"agent": "right", "helper": "too long"}),
		"nobody can fill it": func(context.Context, string) error { return failed },
	} {
		if err := d.Place(t.Context(), "agent", fill, d.Holds); err == nil {
			t.Error(title)
		}
		if left, _ := os.ReadDir(Dir); len(left) != 0 {
			t.Error(title, "leaves", left)
		}
	}
	if (Download{}).Holds(t.Context(), Dir) {
		t.Error("a build without a list of files is never whole")
	}
	if err := d.Place(t.Context(), "agent", write(whole), d.Holds); err != nil {
		t.Fatal(err)
	}
	never := func(context.Context, string) error { t.Error("fills a copy that is there"); return nil }
	if err := d.Place(t.Context(), "agent", never, d.Holds); err != nil {
		t.Error(err)
	}
	if err := os.WriteFile(filepath.Join(d.Folder("agent"), "agent"), []byte("wrong"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := d.Place(t.Context(), "agent", write(whole), d.Holds); err != nil || !d.Holds(t.Context(), d.Folder("agent")) {
		t.Error("a damaged copy stays", err)
	}
}

// The download of an AI program can take minutes. Until then git is there, and what
// it has brought so far stays.
func TestOneInstallationDoesNotHoldUpAnother(t *testing.T) {
	computer(t)
	large, small := Download{Version: "1.0.0", parts: []part{kept("large", "right")}}, Download{Version: "2.0.0", parts: []part{kept("small", "right")}}
	write := func(_ context.Context, dir string) error {
		name, _, _ := strings.Cut(filepath.Base(dir), "-")
		return os.WriteFile(filepath.Join(dir, name), []byte("right"), 0700)
	}
	begun, goOn := make(chan struct{}), make(chan struct{})
	var work sync.WaitGroup
	for range 2 {
		work.Go(func() {
			if err := large.Place(t.Context(), "large", func(ctx context.Context, dir string) error {
				close(begun)
				<-goOn
				return write(ctx, dir)
			}, large.Holds); err != nil {
				t.Error("the slow one", err)
			}
		})
	}
	<-begun
	done := make(chan error, 1)
	go func() { done <- small.Place(t.Context(), "small", write, small.Holds) }()
	select {
	case err := <-done:
		if err != nil {
			t.Error("the quick one", err)
		}
	case <-time.After(5 * time.Second):
		t.Error("waits for the slow one")
	}
	clean()
	close(goOn)
	work.Wait()
	if left, _ := os.ReadDir(Dir); len(left) != 2 || !large.Holds(t.Context(), large.Folder("large")) {
		t.Error("not both and nothing else", left)
	}
}

func TestASilentDownloadEnds(t *testing.T) {
	computer(t)
	published(t, "git", "git.tar.gz", "2.99.0", "", tarball(t, entry{name: "bin/git", text: says, mode: 0755}))
	before := silence
	silence = 50 * time.Millisecond
	t.Cleanup(func() { silence = before })
	transport = answers(func(r *http.Request) (*http.Response, error) {
		from, to := io.Pipe()
		context.AfterFunc(r.Context(), func() { to.CloseWithError(r.Context().Err()) })
		go to.Write([]byte("the first bytes"))
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: from, Request: r}, nil
	})
	start := time.Now()
	if err := Install(t.Context(), "git"); !errors.Is(err, unavailable) || time.Since(start) > 5*time.Second {
		t.Fatal(err, time.Since(start))
	}
	if left, _ := os.ReadDir(Dir); len(left) != 0 {
		t.Error("left", left)
	}
}
