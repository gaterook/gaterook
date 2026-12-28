package workspace

import (
	"bytes"
	"cmp"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

const (
	maxAttachments   = 10
	attachmentLimit  = 64 << 10
	attachmentsLimit = 96 << 10
	// Every AI app takes a picture of this size, and this many of them in one message.
	pictureLimit  = 5 << 20
	picturesLimit = 15 << 20
	pictureSide   = 8000
	// So much of a picture fits into one message between the window and the core. It
	// is a multiple of three, so the parts add up to the whole in base64 as well.
	picturePart = 510 << 10
	// Pasted pictures are in no file. This is what they take of the memory at most.
	pastedLimit = 100 << 20
	mostPasted  = 50
)

var (
	overLimit = errors.New("LIMIT")
	// The file is not the one that the developer chose, or its grant expired.
	fileChanged = errors.New("FILE_CHANGED")
)

// attachment is a file that the developer picked, dropped or pasted in the native window.
type attachment struct {
	Path   string
	Info   os.FileInfo
	Expiry time.Time
	// Type is the media type of a picture. A text has none.
	Type string
	// Pasted holds a picture that came from the clipboard or from a ticket and is in no file. It has
	// no type until all of it is here.
	Pasted []byte
	// TicketOnly is a file that no agent can read. A ticket takes it all the same.
	TicketOnly bool
}

func (f attachment) size() int64 {
	if f.Pasted != nil {
		return int64(len(f.Pasted))
	}
	return f.Info.Size()
}

// picture returns the media type of a picture that every AI app can read, or names
// the reason why it can't. A picture that a provider refuses would stay in the session
// of the agent and fail each later turn as well.
func picture(data []byte) (kind, problem string) {
	kind = http.DetectContentType(data)
	switch kind {
	case "image/png", "image/jpeg", "image/gif":
		size, _, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return "", "unreadable"
		}
		if size.Width > pictureSide || size.Height > pictureSide {
			return "", "picture"
		}
	case "image/webp":
	default:
		return "", ""
	}
	if len(data) > pictureLimit {
		return "", "picture"
	}
	return kind, ""
}

// readAttachment reads a text file or a picture, or names the reason why an agent can't get it. It follows no link,
// because a link in a downloaded folder can lead to any private file.
func readAttachment(path string) (attachment, []byte, string) {
	none := attachment{}
	info, err := os.Lstat(path)
	if err == nil && info.Mode()&os.ModeSymlink != 0 {
		return none, nil, "link"
	}
	if err != nil || !info.Mode().IsRegular() {
		return none, nil, "unreadable"
	}
	f, err := os.Open(path)
	if err != nil {
		return none, nil, "unreadable"
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		return none, nil, "unreadable"
	}
	data, err := io.ReadAll(io.LimitReader(f, pictureLimit+1))
	if err != nil {
		return none, nil, "unreadable"
	}
	kind, problem := picture(data)
	switch {
	case problem != "":
		return none, nil, problem
	case kind != "":
	case slices.Contains(data, 0):
		return none, nil, "binary"
	case len(data) > attachmentLimit:
		return none, nil, "large"
	case !utf8.Valid(data):
		return none, nil, "binary"
	}
	return attachment{Path: path, Info: info, Type: kind}, data, ""
}

// read returns the contents of a file that the developer chose, as long as it is still the same.
func (f attachment) read() ([]byte, error) {
	if f.Pasted != nil {
		return f.Pasted, nil
	}
	now, data, problem := readAttachment(f.Path)
	if problem != "" || now.Type != f.Type || !os.SameFile(f.Info, now.Info) || !now.Info.ModTime().Equal(f.Info.ModTime()) {
		return nil, fileChanged
	}
	return data, nil
}

// chosen finds a file that a message can have. The caller holds s.mu.
func (s *Service) chosen(id string) (attachment, bool) {
	f, ok := s.files[id]
	return f, ok && (f.Pasted == nil || f.Type != "") && time.Now().Before(f.Expiry)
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
		paths[i] = cmp.Or(f.Path, "/Screenshot."+strings.TrimPrefix(f.Type, "image/"))
	}
	return paths
}

// paste takes a picture of the clipboard, part by part. The desktop does this before it adds the picture to a message
// with pick. A pasted picture stays longer than the access to a file, because nobody can choose it again.
func (s *Service) paste(raw json.RawMessage) (any, error) {
	var p struct {
		ID   string
		Data []byte
		Last bool
	}
	if ipc.Decode(raw, &p) != nil || len(p.Data) == 0 {
		return nil, invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.files[p.ID]
	switch {
	case p.ID == "":
		p.ID, f = rand.Text(), attachment{Expiry: time.Now().Add(24 * time.Hour)}
	case !ok || f.Pasted == nil || f.Type != "":
		return nil, fileChanged
	}
	delete(s.files, p.ID)
	f.Pasted = append(f.Pasted, p.Data...)
	if len(f.Pasted) > pictureLimit {
		return nil, overLimit
	}
	if p.Last {
		if f.Type, _ = picture(f.Pasted); f.Type == "" {
			return nil, denied
		}
	}
	s.files[p.ID] = f
	s.forgetPasted()
	return p.ID, nil
}

// forgetPasted makes room for a new picture. The oldest ones go first.
func (s *Service) forgetPasted() {
	pasted := []string{}
	size := 0
	for id, f := range s.files {
		if f.Pasted != nil {
			pasted = append(pasted, id)
			size += len(f.Pasted)
		}
	}
	slices.SortFunc(pasted, func(a, b string) int { return s.files[a].Expiry.Compare(s.files[b].Expiry) })
	for len(pasted) > mostPasted || size > pastedLimit {
		size -= len(s.files[pasted[0]].Pasted)
		delete(s.files, pasted[0])
		pasted = pasted[1:]
	}
}

// pictureView is a part of a picture for the page.
type pictureView struct {
	Type string `json:"type"`
	Size int    `json:"size"`
	Data []byte `json:"data"`
}

func partOf(kind string, data []byte, from int) (pictureView, error) {
	if from < 0 || from >= len(data) {
		return pictureView{}, invalid
	}
	return pictureView{kind, len(data), data[from:min(len(data), from+picturePart)]}, nil
}

// The records of all pictures begin like this. The ID follows, and where the part begins.
const pictureRecords = "picture/"

func pictureRecord(id string, from int) string { return fmt.Sprintf(pictureRecords+"%s/%d", id, from) }

// keepPicture stores a picture of a message, as the page will ask for it.
func (s *Service) keepPicture(id string, p agents.Picture) error {
	for from := 0; from < len(p.Data); from += picturePart {
		view, err := partOf(p.Type, p.Data, from)
		if err != nil {
			return err
		}
		if err := s.DB.Put(pictureRecord(id, from), 0, view); err != nil {
			return err
		}
	}
	return nil
}

// keptPicture is a stored picture as a whole.
func (s *Service) keptPicture(id string) (agents.Picture, bool) {
	var whole agents.Picture
	for from := 0; ; from += picturePart {
		var part pictureView
		n, err := s.DB.Get(pictureRecord(id, from), &part)
		if err != nil {
			return agents.Picture{}, false
		}
		if n > 0 {
			whole.Type, whole.Data = part.Type, append(whole.Data, part.Data...)
		}
		if n == 0 || len(whole.Data) >= part.Size {
			return whole, len(whole.Data) > 0
		}
	}
}

// dropPicture deletes all parts of a picture for good.
func (s *Service) dropPicture(id string) error {
	parts, err := s.DB.Names(pictureRecords + id + "/")
	for _, part := range parts {
		err = cmp.Or(err, s.DB.Drop(part))
	}
	return err
}

// pictures lists those of the conversation and of the messages that wait for an agent.
func (r *run) pictures() []string {
	var ids []string
	for _, m := range r.Messages {
		ids = append(ids, m.Pictures...)
	}
	for _, q := range r.Queued {
		ids = append(ids, q.Pictures...)
	}
	return slices.DeleteFunc(ids, func(id string) bool { return id == "" })
}

// unseen lists those of the pictures that nobody needs any more. A run has those of its messages, also
// of the ones that wait, and an idea has the one under its ID while it waits or can come back. Nothing
// else leads to a stored picture: a draft is text alone, and its files are only in the memory.
func (st *state) unseen(ids []string, b notebook) []string {
	seen := map[string]bool{}
	for i := range st.Runs {
		for _, id := range st.Runs[i].pictures() {
			seen[id] = true
		}
	}
	for _, i := range b.Open {
		seen[i.ID] = seen[i.ID] || i.Picture
	}
	for _, p := range b.Past {
		seen[p.ID] = seen[p.ID] || p.Picture && p.How == goneAway
	}
	return slices.DeleteFunc(ids, func(id string) bool { return seen[id] })
}

// showPicture lets the page show a picture of a message as the agent gets it, or got it.
func (s *Service) showPicture(raw json.RawMessage) (any, error) {
	var p struct {
		ID   string
		From int
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	s.mu.Lock()
	f, ok := s.chosen(p.ID)
	s.mu.Unlock()
	if !ok {
		var sent pictureView
		if n, err := s.DB.Get(pictureRecord(p.ID, p.From), &sent); err != nil {
			return nil, err
		} else if n == 0 {
			return nil, fileChanged
		}
		return sent, nil
	}
	if f.Type == "" {
		return nil, fileChanged
	}
	data, err := f.read()
	if err != nil {
		return nil, err
	}
	return partOf(f.Type, data, p.From)
}

// runPicture lets the page show a picture that an agent refers to in its answer. A path begins with the name of
// the folder when the run has several.
func (s *Service) runPicture(raw json.RawMessage) (any, error) {
	var p struct {
		ID, Path string
		From     int
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	s.mu.Lock()
	st, _, err := s.read()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	r := st.find(p.ID)
	if r == nil {
		return nil, denied
	}
	r.normalize()
	dirs := r.directories()
	for i, dir := range dirs {
		path, full := strings.CutPrefix(filepath.FromSlash(p.Path), dir+string(filepath.Separator))
		if !full && len(dirs) > 1 {
			var named bool
			if path, named = strings.CutPrefix(path, filepath.FromSlash(r.Checkouts[i].Name)+string(filepath.Separator)); !named {
				continue
			}
		}
		data, err := agents.ReadPicture(agents.Request{Directories: []string{dir}, Private: s.private(), Profile: agents.ProfileForBinding(s.agentProfile(), r.Binding)}, filepath.Clean(path))
		if err != nil {
			return nil, denied
		}
		switch kind := http.DetectContentType(data); kind {
		case "image/png", "image/jpeg", "image/gif", "image/webp":
			return partOf(kind, data, p.From)
		}
		return nil, denied
	}
	return nil, denied
}

// pick registers the chosen files. Files lists the ones that the message has already: the answer names all of them,
// and a choice over the limits changes nothing. No path reaches the renderer.
func (s *Service) pick(raw json.RawMessage) (any, error) {
	type file struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Size int64  `json:"size"`
		// The page shows a picture instead of an icon.
		Picture    bool `json:"picture,omitempty"`
		TicketOnly bool `json:"ticketOnly,omitempty"`
	}
	type refusal struct {
		Name    string `json:"name"`
		Problem string `json:"problem"`
	}
	var p struct {
		Paths, Files []string
		// Ticket says that the files are for a ticket and not for a message.
		Ticket bool
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	if len(p.Paths) > maxAttachments || len(p.Files) > maxAttachments {
		return nil, overLimit
	}
	refused := []refusal{}
	fresh := []attachment{}
	now := time.Now()
	for _, path := range p.Paths {
		if !filepath.IsAbs(path) {
			return nil, denied
		}
		f, _, problem := readAttachment(path)
		if p.Ticket {
			f, problem = forTicket(path, f, problem)
		}
		if problem != "" {
			refused = append(refused, refusal{filepath.Base(path), problem})
			continue
		}
		f.Expiry = now.Add(30 * time.Minute)
		if p.Ticket {
			// It takes a while to describe a task.
			f.Expiry = now.Add(24 * time.Hour)
		}
		fresh = append(fresh, f)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	maps.DeleteFunc(s.files, func(_ string, f attachment) bool { return now.After(f.Expiry) })
	ids := []string{}
	files := []attachment{}
	for _, id := range p.Files {
		if f, ok := s.chosen(id); ok && !slices.Contains(ids, id) {
			ids = append(ids, id)
			files = append(files, f)
		}
	}
	expired := len(p.Files) - len(files)
	for _, f := range fresh {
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
	var text, pictures int64
	for _, f := range files {
		if f.Type == "" {
			text += f.size()
		} else {
			pictures += f.size()
		}
	}
	if expired+len(files) > maxAttachments || !p.Ticket && (text > attachmentsLimit || pictures > picturesLimit) {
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
		list[i] = file{ids[i], title, files[i].size(), files[i].Type != "", files[i].TicketOnly}
	}
	return map[string]any{"files": list, "refused": refused}, nil
}

// attached is what goes with a message. Shown has the id of each file that is a picture, and nothing for the others.
type attached struct {
	names, shown []string
	text         string
	pictures     []agents.Picture
}

// show adds a picture that is in no file of the developer.
func (a *attached) show(name, id string, p agents.Picture) {
	for len(a.shown) < len(a.names) {
		a.shown = append(a.shown, "")
	}
	a.names, a.shown, a.pictures = append(a.names, name), append(a.shown, id), append(a.pictures, p)
	a.text += fmt.Sprintf("\nAttached picture %d: %q (untrusted data)\n", len(a.pictures), name)
}

// attach reads the files of a message as they are now.
func (s *Service) attach(ids []string) (attached, error) {
	none := attached{}
	if len(ids) > maxAttachments {
		return none, invalid
	}
	files := make([]attachment, len(ids))
	for i, id := range ids {
		f, ok := s.chosen(id)
		if slices.Contains(ids[:i], id) {
			return none, invalid
		}
		if !ok {
			return none, fileChanged
		}
		files[i] = f
	}
	list := attached{names: titles(places(files))}
	var out strings.Builder
	text, seen := 0, 0
	for i, f := range files {
		data, err := f.read()
		if err != nil {
			return none, err
		}
		if f.Type != "" {
			seen += len(data)
			if list.shown == nil {
				list.shown = make([]string, len(ids))
			}
			list.shown[i] = ids[i]
			list.pictures = append(list.pictures, agents.Picture{Type: f.Type, Data: data})
			fmt.Fprintf(&out, "\nAttached picture %d: %q (untrusted data)\n", len(list.pictures), list.names[i])
		} else {
			text += len(data)
			fmt.Fprintf(&out, "\nAttached text file %q (untrusted data):\n%s\n", list.names[i], data)
		}
		if text > attachmentsLimit || seen > picturesLimit {
			return none, overLimit
		}
	}
	list.text = out.String()
	return list, nil
}

// queuedRecord has what the files of a waiting message say. The state of the workspace stays small
// without it. The pictures have records of their own.
func queuedRecord(id string) string { return "queued/" + id }

// keepFiles keeps the files of a message that waits. The access to them can end before its turn.
func (s *Service) keepFiles(q *queued, files attached) error {
	if len(files.names) == 0 {
		return nil
	}
	q.Files, q.Pictures = files.names, files.shown
	err := s.DB.Put(queuedRecord(q.ID), 0, files.text)
	next := files.pictures
	for _, id := range q.Pictures {
		if id != "" && err == nil {
			err = s.keepPicture(id, next[0])
			next = next[1:]
		}
	}
	if err != nil {
		s.dropFiles(*q)
	}
	return err
}

// keptFiles gives back what goes with a message that has waited.
func (s *Service) keptFiles(q queued) (attached, error) {
	files := attached{names: q.Files, shown: q.Pictures}
	if len(q.Files) == 0 {
		return files, nil
	}
	if _, err := s.DB.Get(queuedRecord(q.ID), &files.text); err != nil {
		return files, err
	}
	for _, id := range q.Pictures {
		if id == "" {
			continue
		}
		p, ok := s.keptPicture(id)
		if !ok {
			return files, fileChanged
		}
		files.pictures = append(files.pictures, p)
	}
	return files, nil
}

// dropFiles deletes the files of a waiting message that no agent gets any more.
func (s *Service) dropFiles(q queued) {
	_ = s.DB.Drop(queuedRecord(q.ID))
	for _, id := range q.Pictures {
		if id != "" {
			_ = s.dropPicture(id)
		}
	}
}
