package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/trackers"
)

const testTicket = "j.12.67.67"

func ticketSystem(t *testing.T, s *Service) {
	t.Helper()
	account := trackers.Binding{Account: trackers.Account{ID: "j", Provider: "jira", Host: "example.atlassian.net", Scopes: []string{"APP"}}, Principal: "self", Containers: map[string]string{"APP": "12"}}
	if err := s.DB.Put("bindings", 0, []trackers.Binding{account}); err != nil {
		t.Fatal(err)
	}
}

func TestTicketTakesFilesThatNoAgentCanRead(t *testing.T) {
	s := runWorkspace(t)
	ticketSystem(t, s)
	dir := t.TempDir()
	notes, archive := contextFile(t, dir, "notes.md", "Keep the order."), contextFile(t, dir, "logs.zip", "PK\x00\x01")
	other := contextFile(t, dir, "more/notes.md", "Another one.")
	link, huge := filepath.Join(dir, "link"), contextFile(t, dir, "video.mov", "\x00")
	if err := errors.Join(os.Symlink(notes, link), os.Truncate(huge, ticketFileLimit+1)); err != nil {
		t.Fatal(err)
	}
	pick := func(ticket bool, files []string, paths ...string) (p struct {
		Files []struct {
			ID, Name            string
			Picture, TicketOnly bool
		}
		Refused []struct{ Name, Problem string }
	}) {
		t.Helper()
		answer, err := s.Handle(t.Context(), "context.pick", encodeRun(t, map[string]any{"paths": paths, "files": files, "ticket": ticket}))
		if err != nil || json.Unmarshal(encodeRun(t, answer), &p) != nil {
			t.Fatal(err)
		}
		return p
	}
	chosen := pick(true, nil, notes, archive, other, link, huge)
	if len(chosen.Files) != 3 || chosen.Files[0].TicketOnly || !chosen.Files[1].TicketOnly || chosen.Files[1].Name != "logs.zip" {
		t.Fatalf("%+v", chosen)
	}
	if want := []struct{ Name, Problem string }{{"link", "link"}, {"video.mov", "huge"}}; !slices.Equal(chosen.Refused, want) {
		t.Fatal(chosen.Refused)
	}
	pasted, err := s.paste(encodeRun(t, map[string]any{"data": pngOf(t, 2, 2), "last": true}))
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{chosen.Files[0].ID, chosen.Files[1].ID, chosen.Files[2].ID, pasted.(string)}
	// A message to an agent still takes nothing that the agent could not read.
	if _, err := s.attach(ids[1:2]); !errors.Is(err, fileChanged) {
		t.Fatal("an archive went to an agent", err)
	}
	if refused := pick(false, nil, archive); len(refused.Files) != 0 || refused.Refused[0].Problem != "binary" {
		t.Fatalf("%+v", refused)
	}

	sent := map[string]string{}
	upload := func(_ context.Context, bindings []trackers.Binding, ticket string, files []trackers.Upload) ([]error, error) {
		if ticket != testTicket || len(bindings) != 1 || bindings[0].ID != "j" {
			t.Error("another ticket or account", ticket, bindings)
		}
		// Its run has taken the files along by now, and a large one takes longer than a list of tickets.
		if !s.trackersMu.TryLock() || !s.mu.TryLock() {
			t.Fatal("everything waits for the files")
		}
		clear(s.files)
		s.mu.Unlock()
		s.trackersMu.Unlock()
		results := make([]error, len(files))
		for i, f := range files {
			data, err := f.Open()
			if err != nil {
				results[i] = err
				continue
			}
			text, _ := io.ReadAll(data)
			_ = data.Close()
			if int64(len(text)) != f.Size {
				t.Error("size of", f.Name)
			}
			sent[f.Name] = string(text)
		}
		return results, nil
	}
	fill := func(input any) (string, error) {
		answer, err := s.fillTicket(t.Context(), encodeRun(t, input), upload)
		return string(encodeRun(t, answer)), err
	}
	for _, files := range [][]string{nil, {ids[0], ids[0]}, {"unknown"}, make([]string, 11)} {
		if _, err := fill(map[string]any{"id": testTicket, "files": files}); err == nil || len(sent) != 0 {
			t.Fatal("sent", files, sent)
		}
	}
	if err := os.WriteFile(archive, []byte("PK\x00\x02 other"), 0600); err != nil {
		t.Fatal(err)
	}
	answer, err := fill(map[string]any{"id": testTicket, "files": ids})
	if err != nil || answer != `[{"name":"logs.zip","problem":"FILE_CHANGED"}]` {
		t.Fatal(answer, err)
	}
	if len(sent) != 3 || sent["notes.md"] != "Keep the order." || sent["notes (2).md"] != "Another one." || sent["Screenshot.png"] != string(pngOf(t, 2, 2)) {
		t.Fatal(sent)
	}
}

func TestAgentGetsThePicturesOfItsTicket(t *testing.T) {
	s := runWorkspace(t)
	ticketSystem(t, s)
	small := pngOf(t, 3, 3)
	reads := []string{}
	s.download = func(_ context.Context, _ []trackers.Binding, ticket, file string, limit int64) ([]byte, error) {
		s.mu.Lock()
		reads = append(reads, file)
		s.mu.Unlock()
		if ticket != testTicket || limit != pictureLimit {
			t.Error("another ticket or limit", ticket, limit)
		}
		switch file {
		case "2":
			return []byte("<svg/>"), nil
		case "3":
			return nil, errors.New("UNAVAILABLE")
		}
		return small, nil
	}
	pasted, err := s.paste(encodeRun(t, map[string]any{"data": pngOf(t, 2, 2), "last": true}))
	if err != nil {
		t.Fatal(err)
	}
	size := int64(len(small))
	issue := &trackers.Issue{ID: testTicket, Files: []trackers.File{
		{ID: "1", Name: "first.png", Size: size, Type: "image/png"}, {ID: "2", Name: "drawing.svg", Size: 6, Type: "image/svg+xml"},
		{ID: "3", Name: "gone.png", Size: size, Type: "image/png"}, {ID: "4", Name: "trace.zip", Size: 9, Type: "application/zip"},
		{ID: "5", Name: "large.png", Size: pictureLimit + 1, Type: "image/png"},
		// The message has just brought this one itself.
		{ID: "6", Name: "Screenshot.png", Size: int64(len(pngOf(t, 2, 2))), Type: "image/png"},
		{ID: "7", Name: "last.png", Size: size, Type: "image/png"},
	}}
	got := s.enclosed(t.Context(), issue, []string{pasted.(string)})
	if !reflect.DeepEqual(got.names, []string{"first.png", "last.png"}) || !reflect.DeepEqual(got.others, []string{"drawing.svg", "gone.png", "trace.zip", "large.png"}) || len(got.pictures) != 2 || got.pictures[0].Type != "image/png" {
		t.Fatalf("%q %q %d", got.names, got.others, len(got.pictures))
	}
	if slices.Sort(reads); !slices.Equal(reads, []string{"1", "2", "3", "7"}) {
		t.Fatal(reads)
	}
	told := got.tell(1)
	for _, part := range []string{`Attached picture 2, from the ticket: "first.png" (untrusted data)`, `Attached picture 3, from the ticket: "last.png"`, `cannot open here (untrusted names): ["drawing.svg" "gone.png" "trace.zip" "large.png"]`} {
		if !strings.Contains(told, part) {
			t.Error("missing", part, "in", told)
		}
	}
	if line := got.line(); line != "\nFiles: first.png, last.png, drawing.svg, gone.png, trace.zip, large.png" {
		t.Error(line)
	}
	if none := (enclosure{}); none.tell(0) != "" || none.line() != "" {
		t.Error("a ticket without files")
	}

	// The page sees the same picture without another request, and only as long as the ticket is one of the person's.
	reads = nil
	show := func(from int) (pictureView, error) {
		view, err := s.Handle(t.Context(), "issue.picture", encodeRun(t, map[string]any{"id": testTicket, "file": "1", "from": from}))
		part, _ := view.(pictureView)
		return part, err
	}
	if part, err := show(0); err != nil || part.Type != "image/png" || part.Size != len(small) || !bytes.Equal(part.Data, small) || len(reads) != 0 {
		t.Fatal(part.Type, part.Size, reads, err)
	}
	if err := s.DB.Put("bindings", 1, []trackers.Binding{}); err != nil {
		t.Fatal(err)
	}
	if _, err := show(0); !errors.Is(err, denied) {
		t.Fatal("a disconnected account still shows its files", err)
	}
}
