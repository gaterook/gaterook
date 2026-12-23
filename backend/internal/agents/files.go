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
		if err != nil || real != name || !filepath.IsAbs(name) || filepath.Dir(name) == name || strings.HasPrefix(req.Profile, name+string(filepath.Separator)) || strings.HasPrefix(name, req.Profile+string(filepath.Separator)) || name == req.Profile {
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

var refused = errors.New("File access denied. Check the selected root, file type, revision or permission.")

func allowedPart(part string) bool {
	lower := strings.ToLower(part)
	if strings.IndexFunc(part, func(r rune) bool { return unicode.IsControl(r) || unicode.In(r, unicode.Cf) }) >= 0 || part == "" || part == "." || part == ".." || !utf8.ValidString(part) || strings.ContainsAny(part, "\\:\r\n\x00") || strings.HasPrefix(lower, ".env") || strings.HasPrefix(lower, ".git") || strings.TrimSpace(part) != part {
		return false
	}
	for _, ext := range []string{".pem", ".key", ".pfx", ".p12", ".jks"} {
		if strings.HasSuffix(lower, ext) {
			return false
		}
	}
	return !slices.Contains([]string{".ssh", ".aws", ".kube", ".grai", ".gaterook", ".codex", ".claude", ".npmrc", ".netrc", "auth.json", "credentials", "id_rsa", "id_ed25519"}, lower)
}

func subfolder(root *os.Root, name string) (*os.Root, error) {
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
		if !allowedPart(part) || err != nil || !st.IsDir() {
			d.Close()
			return nil, refused
		}
		n, err := d.OpenRoot(part)
		d.Close()
		if err != nil {
			return nil, refused
		}
		d = n
	}
	return d, nil
}

func readText(d *os.Root, name string) (string, string, os.FileMode, error) {
	st, err := d.Lstat(name)
	if os.IsNotExist(err) {
		return "", "new", 0600, nil
	}
	if err != nil || !st.Mode().IsRegular() || !singleLink(st) || st.Size() > 256<<10 {
		return "", "", 0, refused
	}
	f, err := d.Open(name)
	if err != nil {
		return "", "", 0, refused
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !os.SameFile(st, after) {
		return "", "", 0, refused
	}
	data, err := io.ReadAll(io.LimitReader(f, 256<<10+1))
	if err != nil || int64(len(data)) != st.Size() || !utf8.Valid(data) || strings.ContainsRune(string(data), 0) {
		return "", "", 0, refused
	}
	sum := sha256.Sum256(data)
	return string(data), hex.EncodeToString(sum[:]), st.Mode().Perm(), nil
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
	d, err := subfolder(root, filepath.Clean(parent))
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
	tmp := ".gaterook-" + rand.Text()
	f, err := d.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", refused
	}
	defer d.Remove(tmp)
	_, err = f.WriteString(*p.Text)
	if err == nil {
		err = f.Chmod(perm)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); e != nil || err != nil {
		return "", refused
	}
	if req.current != nil && !req.current() {
		return "", refused
	}
	replacing.Lock()
	defer replacing.Unlock()
	_, current, mode, err := readText(d, file)
	if err != nil || mode != perm || current != revision || ctx.Err() != nil {
		return "", refused
	}
	if revision == "new" {
		err = d.Link(tmp, file)
	} else {
		err = d.Rename(tmp, file)
	}
	if err != nil {
		return "", refused
	}
	return "Saved. Read the file again for its new revision.", nil
}
