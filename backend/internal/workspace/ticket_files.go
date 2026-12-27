package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

const (
	// ticketFileLimit is the most that one file of a ticket can have. A site can allow less.
	ticketFileLimit = 100 << 20
	// An agent that starts on a ticket gets so many pictures of it.
	ticketPictures = 5
)

// forTicket accepts what an agent could not read. A tracker takes files of every kind.
func forTicket(path string, f attachment, problem string) (attachment, string) {
	switch problem {
	case "", "link", "unreadable":
		return f, problem
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return attachment{}, "unreadable"
	}
	if info.Size() > ticketFileLimit {
		return attachment{}, "huge"
	}
	return attachment{Path: path, Info: info, TicketOnly: true}, ""
}

// open gives the contents of a file for a ticket, as long as it is still the one that the person chose.
func (f attachment) open() (io.ReadCloser, error) {
	if f.Pasted != nil {
		return io.NopCloser(bytes.NewReader(f.Pasted)), nil
	}
	file, err := os.Open(f.Path)
	if err != nil {
		return nil, fileChanged
	}
	now, err := file.Stat()
	if err != nil || !os.SameFile(f.Info, now) || !now.ModTime().Equal(f.Info.ModTime()) || now.Size() != f.Info.Size() {
		_ = file.Close()
		return nil, fileChanged
	}
	return file, nil
}

// trackerAccounts returns the connected ticket systems, with a fresh sign-in for the account of the ticket. An answer or a
// file can take long, and nothing else waits for it. Only a renewal does, because everybody needs its new token.
func (s *Service) trackerAccounts(ctx context.Context, id string) ([]trackers.Binding, error) {
	var list []trackers.Binding
	if _, err := s.DB.Get("bindings", &list); err != nil {
		return nil, err
	}
	if trackers.Fresh(list, id) {
		return list, nil
	}
	s.trackersMu.Lock()
	defer s.trackersMu.Unlock()
	list = nil
	rev, err := s.DB.Get("bindings", &list)
	if err != nil {
		return nil, err
	}
	_, err = s.refreshTracker(ctx, list, rev, id)
	return list, err
}

// sameAccount refuses an answer when the account that gave it was disconnected or changed in the meantime.
func (s *Service) sameAccount(before []trackers.Binding, id string) error {
	var now []trackers.Binding
	if _, err := s.DB.Get("bindings", &now); err != nil {
		return err
	}
	if !trackers.Same(before, now, id) {
		return stale
	}
	return nil
}

type uploader func(ctx context.Context, bindings []trackers.Binding, ticket string, files []trackers.Upload) ([]error, error)

// fillTicket adds the files that the person chose to a ticket. The answer names the ones that did not get there.
func (s *Service) fillTicket(ctx context.Context, raw json.RawMessage, upload uploader) (any, error) {
	type refusal struct {
		Name    string `json:"name"`
		Problem string `json:"problem"`
	}
	var p struct {
		ID    string
		Files []string
	}
	if ipc.Decode(raw, &p) != nil || len(p.Files) == 0 || len(p.Files) > maxAttachments {
		return nil, invalid
	}
	// The first message of a run takes its files along, so they have to be in hand before that.
	files := make([]attachment, len(p.Files))
	s.mu.Lock()
	for i, id := range p.Files {
		f, ok := s.chosen(id)
		if !ok || slices.Contains(p.Files[:i], id) {
			s.mu.Unlock()
			return nil, fileChanged
		}
		files[i] = f
	}
	s.mu.Unlock()
	names := places(files)
	same := map[string]int{}
	uploads := make([]trackers.Upload, len(files))
	for i, f := range files {
		name := filepath.Base(names[i])
		names[i] = name
		if same[name]++; same[name] > 1 {
			ext := filepath.Ext(name)
			names[i] = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), same[name], ext)
		}
		uploads[i] = trackers.Upload{Name: names[i], Size: f.size(), Open: f.open}
	}
	list, err := s.trackerAccounts(ctx, p.ID)
	if err != nil {
		return nil, err
	}
	results, err := upload(ctx, list, p.ID, uploads)
	if err != nil {
		return nil, err
	}
	missing := []refusal{}
	for i, err := range results {
		if err != nil {
			missing = append(missing, refusal{names[i], err.Error()})
		}
	}
	return missing, nil
}

// ticketPicture reads a picture of a ticket. It stays in memory for a while: the page asks for it part by part, and an
// agent can get it after that.
func (s *Service) ticketPicture(ctx context.Context, ticket, file string) (agents.Picture, error) {
	none := agents.Picture{}
	var list []trackers.Binding
	if _, err := s.DB.Get("bindings", &list); err != nil {
		return none, err
	}
	if !trackers.Listed(list, ticket) {
		return none, denied
	}
	key := "ticket/" + ticket + "/" + file
	s.mu.Lock()
	f, ok := s.chosen(key)
	s.mu.Unlock()
	if !ok {
		list, err := s.trackerAccounts(ctx, ticket)
		if err != nil {
			return none, err
		}
		download := s.download
		if download == nil {
			download = trackers.Download
		}
		data, err := download(ctx, list, ticket, file, pictureLimit)
		if err != nil {
			return none, err
		}
		kind, _ := picture(data)
		if kind == "" {
			return none, denied
		}
		f = attachment{Pasted: data, Type: kind, Expiry: time.Now().Add(24 * time.Hour)}
		s.mu.Lock()
		s.files[key] = f
		s.forgetPasted()
		s.mu.Unlock()
	}
	return agents.Picture{Type: f.Type, Data: f.Pasted}, nil
}

// saveTicketFile streams a verified Jira ticket attachment to a native-dialog chosen destination path.
func (s *Service) saveTicketFile(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		ID, File, Path string
	}
	if ipc.Decode(raw, &p) != nil || p.ID == "" || p.File == "" || !filepath.IsAbs(p.Path) {
		return nil, invalid
	}
	dir := filepath.Dir(p.Path)
	dirInfo, err := os.Lstat(dir)
	if err != nil || !dirInfo.IsDir() || dirInfo.Mode()&os.ModeSymlink != 0 {
		return nil, denied
	}
	if existing, err := os.Lstat(p.Path); err == nil {
		if existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular() {
			return nil, denied
		}
	} else if !os.IsNotExist(err) {
		return nil, denied
	}
	var list []trackers.Binding
	if _, err := s.DB.Get("bindings", &list); err != nil {
		return nil, err
	}
	if !trackers.Listed(list, p.ID) {
		return nil, denied
	}
	list, err = s.trackerAccounts(ctx, p.ID)
	if err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(dir, ".gaterook-download-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	remove := true
	defer func() {
		if remove {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()
	meta, err := trackers.DownloadTo(ctx, list, p.ID, p.File, ticketFileLimit, tmp)
	if err != nil {
		return nil, err
	}
	if err := tmp.Chmod(0o600); err != nil {
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpPath, p.Path); err != nil {
		return nil, err
	}
	remove = false
	return map[string]any{"name": meta.Name, "size": meta.Size}, nil
}

// showTicketPicture lets the page show a picture of a ticket.
func (s *Service) showTicketPicture(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		ID, File string
		From     int
	}
	if ipc.Decode(raw, &p) != nil {
		return nil, invalid
	}
	picture, err := s.ticketPicture(ctx, p.ID, p.File)
	if err != nil {
		return nil, err
	}
	return partOf(picture.Type, picture.Data, p.From)
}

// enclosure is what the agent gets of the files of a ticket: its first pictures, and the names of the others.
type enclosure struct {
	names, others []string
	pictures      []agents.Picture
}

// enclosed reads the files of a ticket for the run that starts on it. The message can bring some of them itself. A
// picture that does not come in time is no reason to hold the start up.
func (s *Service) enclosed(ctx context.Context, issue *trackers.Issue, message []string) enclosure {
	type key struct {
		name string
		size int64
	}
	brought := map[key]bool{}
	room := int64(picturesLimit)
	s.mu.Lock()
	for _, id := range message {
		if f, ok := s.chosen(id); ok {
			brought[key{filepath.Base(places([]attachment{f})[0]), f.size()}] = true
			if f.Type != "" {
				room -= f.size()
			}
		}
	}
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	list := []trackers.File{}
	for _, f := range issue.Files {
		if !brought[key{f.Name, f.Size}] {
			list = append(list, f)
		}
	}
	read := make([]agents.Picture, len(list))
	var group sync.WaitGroup
	asked := 0
	for i, f := range list {
		if !strings.HasPrefix(f.Type, "image/") || f.Size > min(pictureLimit, room) || asked == ticketPictures {
			continue
		}
		asked++
		room -= f.Size
		group.Go(func() { read[i], _ = s.ticketPicture(ctx, issue.ID, f.ID) })
	}
	group.Wait()
	out := enclosure{}
	for i, f := range list {
		if read[i].Data == nil {
			out.others = append(out.others, f.Name)
			continue
		}
		out.names = append(out.names, f.Name)
		out.pictures = append(out.pictures, read[i])
	}
	return out
}

// tell describes the files to the agent. Before them it has seen so many pictures of the message.
func (e enclosure) tell(before int) string {
	var out strings.Builder
	for i, name := range e.names {
		fmt.Fprintf(&out, "\nAttached picture %d, from the ticket: %q (untrusted data)\n", before+i+1, name)
	}
	if len(e.others) > 0 {
		fmt.Fprintf(&out, "\nThe ticket has other files that you cannot open here (untrusted names): %q\n", e.others)
	}
	return out.String()
}

// line names the files for the person, after the description of the ticket.
func (e enclosure) line() string {
	if len(e.names)+len(e.others) == 0 {
		return ""
	}
	return "\nFiles: " + strings.Join(slices.Concat(e.names, e.others), ", ")
}
