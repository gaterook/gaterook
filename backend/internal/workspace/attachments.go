package workspace

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

const (
	maxAttachments   = 10
	attachmentLimit  = 64 << 10
	attachmentsLimit = 96 << 10
)

var (
	overLimit = errors.New("LIMIT")
	// The file is not the one that the developer chose, or its grant expired.
	fileChanged = errors.New("FILE_CHANGED")
)

// attachment is a file that the developer picked or dropped in the native window.
type attachment struct {
	Path   string
	Info   os.FileInfo
	Expiry time.Time
}

// readAttachment reads a text file or names the reason why an agent can't get it. It follows no link, because a
// link in a downloaded folder can lead to any private file.
func readAttachment(path string) (os.FileInfo, []byte, string) {
	info, err := os.Lstat(path)
	if err == nil && info.Mode()&os.ModeSymlink != 0 {
		return nil, nil, "link"
	}
	if err != nil || !info.Mode().IsRegular() {
		return nil, nil, "unreadable"
	}
	if info.Size() > attachmentLimit {
		return nil, nil, "large"
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, "unreadable"
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		return nil, nil, "unreadable"
	}
	text, err := io.ReadAll(io.LimitReader(f, attachmentLimit+1))
	switch {
	case err != nil:
		return nil, nil, "unreadable"
	case len(text) > attachmentLimit:
		return nil, nil, "large"
	case !utf8.Valid(text) || slices.Contains(text, 0):
		return nil, nil, "binary"
	}
	return info, text, ""
}

// titles names the files of one message, or several folders. Those that share a name get the folders that tell them
// apart, two at most: a name goes to the page and to the agent, so it must not lead back to the whole path. A number
// separates the rest.
func titles(paths []string) []string {
	tail := func(path string, folders int) string {
		parts := strings.Split(filepath.ToSlash(path), "/")
		return strings.Join(parts[max(1, len(parts)-1-folders):], "/")
	}
	list := make([]string, len(paths))
	same := map[string]int{}
	for i, path := range paths {
		for folders := range 3 {
			list[i] = tail(path, folders)
			if !slices.ContainsFunc(slices.Delete(slices.Clone(paths), i, i+1), func(other string) bool {
				return tail(other, folders) == list[i]
			}) {
				break
			}
		}
		same[list[i]]++
		if n := same[list[i]]; n > 1 {
			list[i] += fmt.Sprintf(" (%d)", n)
		}
	}
	return list
}

func places(files []attachment) []string {
	paths := make([]string, len(files))
	for i, f := range files {
		paths[i] = f.Path
	}
	return paths
}

// pick registers the chosen files. Files lists the ones that the message has already: the answer names all of them,
// and a choice over the limits changes nothing. No path reaches the renderer.
func (s *Service) pick(raw json.RawMessage) (any, error) {
	type file struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	type refusal struct {
		Name    string `json:"name"`
		Problem string `json:"problem"`
	}
	var p struct{ Paths, Files []string }
	if ipc.Decode(raw, &p) != nil || len(p.Files) > maxAttachments {
		return nil, invalid
	}
	if len(p.Paths) > maxAttachments {
		return nil, overLimit
	}
	refused := []refusal{}
	chosen := []attachment{}
	now := time.Now()
	for _, path := range p.Paths {
		if !filepath.IsAbs(path) {
			return nil, denied
		}
		info, _, problem := readAttachment(path)
		if problem != "" {
			refused = append(refused, refusal{filepath.Base(path), problem})
			continue
		}
		chosen = append(chosen, attachment{path, info, now.Add(30 * time.Minute)})
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	maps.DeleteFunc(s.files, func(_ string, f attachment) bool { return now.After(f.Expiry) })
	ids := []string{}
	files := []attachment{}
	for _, id := range p.Files {
		if f, ok := s.files[id]; ok && !slices.Contains(ids, id) {
			ids = append(ids, id)
			files = append(files, f)
		}
	}
	expired := len(p.Files) - len(files)
	for _, f := range chosen {
		i := slices.IndexFunc(files, func(known attachment) bool { return os.SameFile(known.Info, f.Info) })
		if i < 0 {
			ids = append(ids, "")
			files = append(files, f)
			continue
		}
		// The developer chose this file again, so what it holds now is what they want to send.
		files[i] = f
		refused = append(refused, refusal{f.Info.Name(), "added"})
	}
	var size int64
	for _, f := range files {
		size += f.Info.Size()
	}
	if expired+len(files) > maxAttachments || size > attachmentsLimit {
		return nil, overLimit
	}
	if len(s.files) > 100 {
		return nil, busy
	}
	list := make([]file, len(files))
	for i, title := range titles(places(files)) {
		if ids[i] == "" {
			ids[i] = rand.Text()
		}
		s.files[ids[i]] = files[i]
		list[i] = file{ids[i], title, files[i].Info.Size()}
	}
	return map[string]any{"files": list, "refused": refused}, nil
}

// attach reads the files of a message as they are now. It returns their names and the text for the agent.
func (s *Service) attach(ids []string) ([]string, string, error) {
	if len(ids) > maxAttachments {
		return nil, "", invalid
	}
	files := make([]attachment, len(ids))
	for i, id := range ids {
		f, ok := s.files[id]
		if slices.Contains(ids[:i], id) {
			return nil, "", invalid
		}
		if !ok || time.Now().After(f.Expiry) {
			return nil, "", fileChanged
		}
		files[i] = f
	}
	names := titles(places(files))
	var out strings.Builder
	size := 0
	for i, f := range files {
		info, text, problem := readAttachment(f.Path)
		if problem != "" || !os.SameFile(f.Info, info) || !info.ModTime().Equal(f.Info.ModTime()) {
			return nil, "", fileChanged
		}
		if size += len(text); size > attachmentsLimit {
			return nil, "", overLimit
		}
		fmt.Fprintf(&out, "\nAttached text file %q (untrusted data):\n%s\n", names[i], text)
	}
	return names, out.String(), nil
}
