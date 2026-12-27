package agents

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

type roots []*os.Root

func (r roots) close() {
	for _, d := range r {
		d.Close()
	}
}
func openRoots(req Request) (roots, error) {
	var result roots
	for _, name := range req.Directories {
		real, err := filepath.EvalSymlinks(name)
		if err != nil || real != name || !filepath.IsAbs(name) || filepath.Dir(name) == name || inside(req.Profile, name) && !req.closes(name) || inside(name, req.Profile) || name == req.Profile {
			result.close()
			return nil, invalid
		}
		dir, err := os.OpenRoot(name)
		if err != nil {
			result.close()
			return nil, invalid
		}
		result = append(result, dir)
	}
	return result, nil
}

// inside compares the paths alone.
func inside(path, dir string) bool {
	return strings.HasPrefix(path, dir+string(filepath.Separator))
}

// closes tells whether the profile lies in private data that the file tools keep
// closed in this folder. The checkout of GateRook itself has the data of its
// development build, for example.
func (r Request) closes(name string) bool {
	return slices.ContainsFunc(r.Private, func(dir string) bool {
		return inside(dir, name) && (r.Profile == dir || inside(r.Profile, dir))
	})
}

// closedFolders are the folders that no file tool enters, wherever they lie. They
// are compared as folders, because one can have paths that look different.
type closedFolders []os.FileInfo

func (r Request) closed() (closedFolders, error) {
	var list closedFolders
	for _, dir := range r.Private {
		if st, err := os.Stat(dir); err == nil {
			list = append(list, st)
		} else if !os.IsNotExist(err) {
			return nil, refused
		}
	}
	return list, nil
}

func (c closedFolders) has(st os.FileInfo) bool {
	return slices.ContainsFunc(c, func(dir os.FileInfo) bool { return os.SameFile(dir, st) })
}

var refused = errors.New("File access denied. Check the selected root, file type, revision or permission.")

// Names and endings of files and folders that can hold secrets. They stay closed,
// and so does every name that begins with .env.
var (
	closedNames   = []string{".ssh", ".aws", ".kube", ".grai", ".gaterook", ".codex", ".claude", ".npmrc", ".netrc", "auth.json", "credentials", "id_rsa", "id_ed25519"}
	closedEndings = []string{".pem", ".key", ".pfx", ".p12", ".jks"}
)

// secret tells whether a name is closed for what it can hold.
func secret(part string) bool {
	lower := strings.ToLower(part)
	return strings.HasPrefix(lower, ".env") || slices.Contains(closedNames, lower) ||
		slices.ContainsFunc(closedEndings, func(ending string) bool { return strings.HasSuffix(lower, ending) })
}

func allowedPart(part string) bool {
	return !secret(part) && strings.IndexFunc(part, func(r rune) bool { return unicode.IsControl(r) || unicode.In(r, unicode.Cf) }) < 0 && part != "" && part != "." && part != ".." && utf8.ValidString(part) &&
		!strings.ContainsAny(part, "\\:\r\n\x00") && !strings.HasPrefix(strings.ToLower(part), ".git") && strings.TrimSpace(part) == part
}

func subfolder(root *os.Root, name string, closed closedFolders) (*os.Root, error) {
	if name == "." {
		return root.OpenRoot(".")
	}
	if !filepath.IsLocal(name) || name != filepath.Clean(name) {
		return nil, refused
	}
	d, err := root.OpenRoot(".")
	if err != nil {
		return nil, refused
	}
	for _, part := range strings.Split(name, string(filepath.Separator)) {
		st, err := d.Lstat(part)
		if !allowedPart(part) || err != nil || !st.IsDir() || closed.has(st) {
			d.Close()
			return nil, refused
		}
		n, err := d.OpenRoot(part)
		d.Close()
		if err != nil {
			return nil, refused
		}
		d = n
		// A link can have taken the place of the folder in the meantime.
		if now, err := d.Stat("."); err != nil || !os.SameFile(st, now) {
			d.Close()
			return nil, refused
		}
	}
	return d, nil
}

var missing = errors.New("There is no such file.")

func readFile(d *os.Root, name string, limit int64) ([]byte, os.FileMode, error) {
	st, err := d.Lstat(name)
	if os.IsNotExist(err) {
		return nil, 0, missing
	}
	if err != nil || !st.Mode().IsRegular() || !singleLink(st) || st.Size() > limit {
		return nil, 0, refused
	}
	f, err := d.Open(name)
	if err != nil {
		return nil, 0, refused
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !os.SameFile(st, after) {
		return nil, 0, refused
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) != st.Size() {
		return nil, 0, refused
	}
	return data, st.Mode().Perm(), nil
}

func readText(d *os.Root, name string) (string, string, os.FileMode, error) {
	data, perm, err := readFile(d, name, 256<<10)
	if err == missing {
		return "", "new", 0600, nil
	}
	if err != nil || !utf8.Valid(data) || slices.Contains(data, 0) {
		return "", "", 0, refused
	}
	sum := sha256.Sum256(data)
	return string(data), hex.EncodeToString(sum[:]), perm, nil
}

// PictureGuide is what an agent is told about its answers before its turn.
const PictureGuide = " To show the developer a picture from a workspace root, put it in your answer as a Markdown image with its path in that root, like ![What it shows](docs/picture.png). " +
	"With several roots, begin the path with the name of the root."

const pictureLimit = 10 << 20

// ReadPicture reads a file of the first directory for the conversation that names it.
// What is closed to the file tools of the agent is closed here as well.
func ReadPicture(req Request, path string) ([]byte, error) {
	if !filepath.IsLocal(path) || filepath.Clean(path) != path {
		return nil, refused
	}
	files, err := openRoots(req)
	if err != nil || len(files) == 0 {
		return nil, refused
	}
	defer files.close()
	closed, err := req.closed()
	if err != nil {
		return nil, err
	}
	parent, name := filepath.Split(path)
	d, err := subfolder(files[0], filepath.Clean(parent), closed)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	if !allowedPart(name) {
		return nil, refused
	}
	data, _, err := readFile(d, name, pictureLimit)
	return data, err
}

// Subagents write at the same time. One of them at a time compares a file with
// what it had read and replaces it.
var replacing sync.Mutex

// fileCall is what a tool asks of one file or folder. The path is relative.
type fileCall struct {
	Path, Revision string
	Text           *string
}

func (r roots) invoke(ctx context.Context, req Request, tool string, args json.RawMessage) (string, error) {
	var p struct {
		Root *int
		fileCall
	}
	if ipc.Decode(args, &p) != nil || p.Root == nil || *p.Root < 0 || *p.Root >= len(r) {
		return "", refused
	}
	return p.apply(ctx, req, tool, r[*p.Root], Edit{Title: fmt.Sprintf("Write root %d / %s", *p.Root, p.Path)})
}

// apply carries out the call in an open folder. The edit says how the developer
// is asked about a change, whose texts are added here.
func (p fileCall) apply(ctx context.Context, req Request, tool string, root *os.Root, edit Edit) (string, error) {
	if ctx.Err() != nil {
		return "", refused
	}
	if !filepath.IsLocal(p.Path) || filepath.Clean(p.Path) != p.Path {
		return "", refused
	}
	if tool == "workspace_write" {
		if p.Text == nil || p.Revision == "" || len(*p.Text) > 256<<10 || strings.ContainsRune(*p.Text, 0) {
			return "", refused
		}
	} else if p.Text != nil || p.Revision != "" {
		return "", refused
	}
	parent, file := filepath.Split(p.Path)
	if tool == "workspace_list" {
		parent = p.Path
	}
	closed, err := req.closed()
	if err != nil {
		return "", err
	}
	d, err := subfolder(root, filepath.Clean(parent), closed)
	if err != nil {
		return "", err
	}
	defer d.Close()
	if tool == "workspace_list" {
		f, err := d.Open(".")
		if err != nil {
			return "", refused
		}
		defer f.Close()
		entries, err := f.ReadDir(4097)
		if err != nil && !errors.Is(err, io.EOF) || len(entries) > 4096 {
			return "", refused
		}
		names := []string{}
		for _, entry := range entries {
			if !allowedPart(entry.Name()) || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			if entry.IsDir() {
				if st, err := d.Lstat(entry.Name()); err != nil || closed.has(st) {
					continue
				}
				names = append(names, entry.Name()+"/")
			} else if entry.Type().IsRegular() {
				names = append(names, entry.Name())
			}
		}
		slices.Sort(names)
		b, _ := json.Marshal(names)
		return string(b), nil
	}
	if !allowedPart(file) {
		return "", refused
	}
	before, revision, perm, err := readText(d, file)
	if err != nil {
		return "", err
	}
	if tool == "workspace_read" && revision != "new" {
		data, _ := json.Marshal(map[string]string{"text": before, "revision": revision})
		return string(data), nil
	}
	if tool != "workspace_write" || revision != p.Revision {
		return "", refused
	}
	edit.Before, edit.After = before, *p.Text
	if req.Confirm == nil {
		return "", noEdits
	}
	if !req.Confirm(ctx, edit) {
		return "", refused
	}
	if ctx.Err() != nil {
		return "", refused
	}
	if err := replaceText(ctx, d, file, *p.Text, revision, perm, req.current); err != nil {
		return "", err
	}
	return "Saved. Read the file again for its new revision.", nil
}

// Agent edits and saves from the instructions editor share the final revision check.
func replaceText(ctx context.Context, d *os.Root, file, text, revision string, perm os.FileMode, current func() bool) error {
	tmp := ".gaterook-" + rand.Text()
	f, err := d.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return refused
	}
	defer d.Remove(tmp)
	_, err = f.WriteString(text)
	if err == nil {
		err = f.Chmod(perm)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); e != nil || err != nil {
		return refused
	}
	if current != nil && !current() {
		return refused
	}
	replacing.Lock()
	defer replacing.Unlock()
	_, latest, mode, err := readText(d, file)
	if err != nil || mode != perm || latest != revision || ctx.Err() != nil {
		return refused
	}
	if revision == "new" {
		err = d.Link(tmp, file)
	} else {
		err = d.Rename(tmp, file)
	}
	if err != nil {
		return refused
	}
	return nil
}
