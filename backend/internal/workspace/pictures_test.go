package workspace

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

func pngOf(t *testing.T, width, height int) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, width, height))); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// padded makes a picture of the given size in bytes. Readers pass over the added chunk.
func padded(t *testing.T, size int) []byte {
	t.Helper()
	data := pngOf(t, 2, 2)
	head := len("\x89PNG\r\n\x1a\n") + 25
	chunk := binary.BigEndian.AppendUint32(nil, uint32(size-len(data)-12))
	chunk = append(append(chunk, "teXt"...), make([]byte, size-len(data)-12)...)
	chunk = binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
	return append(append(bytes.Clone(data[:head]), chunk...), data[head:]...)
}

// pastePicture sends a picture as the desktop does.
func pastePicture(t *testing.T, s *Service, data []byte) (string, error) {
	t.Helper()
	id := ""
	for from := 0; from < len(data); from += picturePart {
		to := min(len(data), from+picturePart)
		answer, err := s.Handle(t.Context(), "private.context.paste", encodeRun(t, map[string]any{"id": id, "data": data[from:to], "last": to == len(data)}))
		if err != nil {
			return "", err
		}
		id = answer.(string)
	}
	return id, nil
}

func pasted(t *testing.T, s *Service, data []byte) string {
	t.Helper()
	id, err := pastePicture(t, s, data)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func showPicture(t *testing.T, s *Service, id string) (kind string, data []byte, err error) {
	t.Helper()
	for {
		answer, err := s.Handle(t.Context(), "context.picture", encodeRun(t, map[string]any{"id": id, "from": len(data)}))
		if err != nil {
			return "", nil, err
		}
		body := encodeRun(t, answer)
		if len(body) > 780000 {
			t.Fatal("does not fit into one message", len(body))
		}
		var part struct {
			Type string
			Size int
			Data []byte
		}
		if err := json.Unmarshal(body, &part); err != nil {
			t.Fatal(err)
		}
		if data = append(data, part.Data...); len(data) >= part.Size {
			return part.Type, data, nil
		}
	}
}

func TestPicturesReachTheAgent(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	var photo, moving bytes.Buffer
	if err := errors.Join(jpeg.Encode(&photo, image.NewGray(image.Rect(0, 0, 8, 8)), nil), gif.Encode(&moving, image.NewGray(image.Rect(0, 0, 8, 8)), nil)); err != nil {
		t.Fatal(err)
	}
	large, small := padded(t, pictureLimit), pngOf(t, 3, 3)
	one, two := pasted(t, s, large), pasted(t, s, small)
	picked, err := pickFiles(t, s, []string{one, two},
		contextFile(t, dir, "notes.md", "Keep the order."),
		contextFile(t, dir, "photo.jpg", photo.String()),
		contextFile(t, dir, "moving.gif", moving.String()),
	)
	if err != nil || len(picked.Refused) != 0 {
		t.Fatal(picked, err)
	}
	want := []string{"Screenshot.png", "Screenshot.png (2)", "notes.md", "photo.jpg", "moving.gif"}
	for i, f := range picked.Files {
		if f.Name != want[i] || f.Picture != (f.Name != "notes.md") {
			t.Fatal(f)
		}
	}
	if ids := picked.ids(); ids[0] != one || ids[1] != two || picked.Files[0].Size != pictureLimit {
		t.Fatal(picked.Files)
	}
	sent, err := s.attach(picked.ids())
	if err != nil || !reflect.DeepEqual(sent.names, want) || !reflect.DeepEqual(sent.shown, []string{one, two, "", picked.Files[3].ID, picked.Files[4].ID}) {
		t.Fatal(sent.names, sent.shown, err)
	}
	if !reflect.DeepEqual(sent.pictures, []agents.Picture{{Type: "image/png", Data: large}, {Type: "image/png", Data: small}, {Type: "image/jpeg", Data: photo.Bytes()}, {Type: "image/gif", Data: moving.Bytes()}}) {
		t.Fatal("other pictures")
	}
	for _, part := range []string{"picture 1: \"Screenshot.png\"", "picture 2: \"Screenshot.png (2)\"", "picture 3: \"photo.jpg\"", "Keep the order."} {
		if !strings.Contains(sent.text, part) {
			t.Error("the agent can't tell the pictures apart", part)
		}
	}
	for i, want := range [][]byte{large, small, nil, photo.Bytes()} {
		kind, data, err := showPicture(t, s, picked.Files[i].ID)
		if want == nil {
			if !errors.Is(err, fileChanged) {
				t.Error("showed a text as a picture", err)
			}
		} else if err != nil || !strings.HasPrefix(kind, "image/") || !bytes.Equal(data, want) {
			t.Error("the page shows another picture", i, kind, err)
		}
	}
}

func TestOnlyWholePicturesCanBePasted(t *testing.T) {
	s := runWorkspace(t)
	small := pngOf(t, 3, 3)
	for name, tc := range map[string]struct {
		data []byte
		want error
	}{
		"text":          {[]byte("token"), denied},
		"a page":        {[]byte("<svg xmlns='http://www.w3.org/2000/svg'/>"), denied},
		"half a header": {small[:12], denied},
		"too wide":      {pngOf(t, pictureSide+1, 1), denied},
		"too large":     {padded(t, pictureLimit+1), overLimit},
	} {
		if _, err := pastePicture(t, s, tc.data); !errors.Is(err, tc.want) || len(s.files) != 0 {
			t.Error(name, err, len(s.files))
		}
	}
	for name, input := range map[string]string{
		"nothing": `{"id":"","data":"","last":true}`, "not base64": `{"id":"","data":"?","last":true}`,
		"a path": `{"id":"","data":"AAAA","path":"/etc/hosts"}`,
	} {
		if _, err := s.paste([]byte(input)); !errors.Is(err, invalid) {
			t.Error(name, err)
		}
	}

	// A picture that is not complete is in no message, and a complete one stays as it is.
	add := func(id string, last bool) (any, error) {
		return s.paste(encodeRun(t, map[string]any{"id": id, "data": small, "last": last}))
	}
	begun, err := add("", false)
	if err != nil {
		t.Fatal(err)
	}
	half := begun.(string)
	if picked, err := pickFiles(t, s, []string{half}); err != nil || len(picked.Files) != 0 {
		t.Error("added half a picture", picked, err)
	}
	if _, err := s.attach([]string{half}); !errors.Is(err, fileChanged) {
		t.Error("sent half a picture", err)
	}
	if _, _, err := showPicture(t, s, half); !errors.Is(err, fileChanged) {
		t.Error("showed half a picture", err)
	}
	whole := pasted(t, s, small)
	text, err := pickFiles(t, s, nil, contextFile(t, t.TempDir(), "notes.md", "text"))
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{whole, text.Files[0].ID, "forged"} {
		if _, err := add(id, true); !errors.Is(err, fileChanged) {
			t.Error("added to another file", err)
		}
	}
	if _, data, err := showPicture(t, s, whole); err != nil || !bytes.Equal(data, small) {
		t.Error("the picture changed", err)
	}
}

func TestPicturesHaveTheirOwnLimit(t *testing.T) {
	s := runWorkspace(t)
	dir := t.TempDir()
	path := contextFile(t, dir, "photo.png", string(padded(t, pictureLimit)))
	full, err := pickFiles(t, s, []string{pasted(t, s, padded(t, pictureLimit)), pasted(t, s, padded(t, pictureLimit))}, path,
		contextFile(t, dir, "a.log", strings.Repeat("x", attachmentLimit)), contextFile(t, dir, "b.log", strings.Repeat("x", attachmentsLimit-attachmentLimit)))
	if err != nil || len(full.Files) != 5 {
		t.Fatal("refused files at the limit", err)
	}
	if _, err := pickFiles(t, s, append(full.ids(), pasted(t, s, pngOf(t, 2, 2)))); !errors.Is(err, overLimit) {
		t.Fatal("took more pictures than a message can hold", err)
	}
	picked, err := pickFiles(t, s, nil,
		contextFile(t, dir, "wide.png", string(pngOf(t, pictureSide+1, 1))),
		contextFile(t, dir, "large.png", string(padded(t, pictureLimit+1))),
		contextFile(t, dir, "broken.png", string(pngOf(t, 2, 2)[:20])),
		contextFile(t, dir, "report.pdf", "%PDF-1.7\x00"+strings.Repeat("x", attachmentLimit)),
	)
	if err != nil || len(picked.Files) != 0 || len(picked.Refused) != 4 {
		t.Fatal(picked, err)
	}
	for i, want := range []string{"picture", "picture", "unreadable", "binary"} {
		if got := picked.Refused[i]; got.Problem != want {
			t.Error(got)
		}
	}

	// A picture of a file is shown and sent only as long as it is the one they chose.
	if err := os.WriteFile(path, pngOf(t, 5, 5), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := showPicture(t, s, full.Files[2].ID); !errors.Is(err, fileChanged) {
		t.Error("showed a changed file", err)
	}
	if _, err := s.attach(full.ids()); !errors.Is(err, fileChanged) {
		t.Error("sent a changed file", err)
	}
}

func TestPastedPicturesMakeRoomForNewOnes(t *testing.T) {
	s := runWorkspace(t)
	large := padded(t, pictureLimit)
	first := pasted(t, s, large)
	// Each picture has its own time, so the oldest one is known.
	age := func(id string, by time.Duration) {
		f := s.files[id]
		f.Expiry = f.Expiry.Add(-by)
		s.files[id] = f
	}
	age(first, time.Hour)
	for range pastedLimit / pictureLimit {
		pasted(t, s, large)
	}
	if _, ok := s.files[first]; ok || len(s.files) != pastedLimit/pictureLimit {
		t.Fatal("pasted pictures take all memory", len(s.files))
	}
	clear(s.files)
	for range mostPasted + 5 {
		pasted(t, s, pngOf(t, 2, 2))
	}
	if len(s.files) != mostPasted {
		t.Fatal(len(s.files))
	}
	for id := range s.files {
		age(id, 25*time.Hour)
	}
	if _, err := pickFiles(t, s, nil); err != nil || len(s.files) != 0 {
		t.Fatal("kept pictures for ever", err, len(s.files))
	}
}

// The next message of the same turn has its own words and none of the pictures.
func TestPicturesGoWithTheirOwnMessage(t *testing.T) {
	atDesk(t, func(d *desk) {
		small := pngOf(d.T, 3, 3)
		id := pasted(d.T, d.s, small)
		picked, err := pickFiles(d.T, d.s, []string{id}, contextFile(d.T, d.TempDir(), "notes.md", "text"))
		if err != nil {
			d.Fatal(err)
		}
		if err := d.do("run.send", command{Text: "What is wrong here?", Files: picked.ids()}); err != nil {
			d.Fatal(err)
		}
		req := d.begun()
		if len(req.Pictures) != 1 || req.Pictures[0].Type != "image/png" || !bytes.Equal(req.Pictures[0].Data, small) || !strings.Contains(req.Prompt, "Screenshot.png") {
			d.Fatal(req.Prompt, req.Pictures)
		}
		if m := storedRun(d.T, d.s).Messages; !reflect.DeepEqual(m[len(m)-1].Files, []string{"Screenshot.png", "notes.md"}) || !reflect.DeepEqual(m[len(m)-1].Pictures, []string{id, ""}) {
			d.Error(m)
		}
		d.send("And now?", true)
		d.finish()
		if req = d.begun(); len(req.Pictures) != 0 || !strings.HasPrefix(req.Prompt, "And now?") {
			d.Error("sent a picture twice", req.Prompt)
		}
		d.finish()
		// It is gone from the memory once it is sent, and the conversation keeps it.
		if err := d.do("run.send", command{Text: "Again", Files: []string{id}}); !errors.Is(err, fileChanged) {
			d.Error(err)
		}
		if _, data, err := showPicture(d.T, d.s, id); err != nil || !bytes.Equal(data, small) || len(d.s.files) != 0 {
			d.Error("the conversation lost its picture", err)
		}
		if _, _, err := showPicture(d.T, d.s, picked.Files[1].ID); !errors.Is(err, fileChanged) {
			d.Error("kept the text of a file", err)
		}
	})
}

func TestTheConversationKeepsALargePicture(t *testing.T) {
	s := runWorkspace(t)
	large := padded(t, pictureLimit)
	s.keepPicture("one", agents.Picture{Type: "image/png", Data: large})
	kind, data, err := showPicture(t, s, "one")
	if err != nil || kind != "image/png" || !bytes.Equal(data, large) {
		t.Fatal(kind, len(data), err)
	}
	for _, input := range []string{`{"id":"one","from":1}`, `{"id":"one","from":-1}`, `{"id":"two","from":0}`, `{"id":"../state","from":0}`, `{"id":"","from":0}`} {
		if v, err := s.showPicture([]byte(input)); !errors.Is(err, fileChanged) {
			t.Error(input, v, err)
		}
	}
}

// An answer can show pictures of the run's own folders and of nothing else.
func TestAnAnswerShowsPicturesOfTheRun(t *testing.T) {
	s := runWorkspace(t)
	dir := func() string {
		dir, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		return dir
	}
	web, api, other := dir(), dir(), dir()
	small := string(pngOf(t, 3, 3))
	for _, path := range []string{"docs/shot one.png", ".env/shot.png", ".git/shot.png", "secret.key"} {
		contextFile(t, web, path, small)
	}
	contextFile(t, web, "notes.png", "token")
	contextFile(t, web, "drawing.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>")
	contextFile(t, web, "huge.png", string(padded(t, 10<<20+1)))
	contextFile(t, api, "large.png", string(padded(t, 10<<20)))
	outside := contextFile(t, other, "shot.png", small)
	if err := errors.Join(os.Symlink(outside, filepath.Join(web, "link.png")), os.Link(outside, filepath.Join(web, "twin.png")), os.Symlink(other, filepath.Join(web, "away"))); err != nil {
		t.Fatal(err)
	}
	st, n, err := s.read()
	if err != nil {
		t.Fatal(err)
	}
	st.Runs = []run{
		{summary: summary{ID: "one", Checkouts: []checkout{{Name: "web"}}}, Grants: []grant{{Directory: web}}},
		{summary: summary{ID: "both", Checkouts: []checkout{{Name: "web"}, {Name: "api"}}}, Grants: []grant{{Directory: web}, {Directory: api}}},
	}
	if err := s.DB.Put("state", n, st); err != nil {
		t.Fatal(err)
	}
	show := func(id, path string, from int) (pictureView, error) {
		v, err := s.Handle(t.Context(), "run.picture", encodeRun(t, map[string]any{"id": id, "path": path, "from": from}))
		view, _ := v.(pictureView)
		return view, err
	}
	for _, tc := range [][2]string{{"one", "docs/shot one.png"}, {"one", "./docs/shot one.png"}, {"one", web + "/docs/shot one.png"}, {"both", "web/docs/shot one.png"}, {"both", web + "/docs/shot one.png"}} {
		if v, err := show(tc[0], tc[1], 0); err != nil || v.Type != "image/png" || string(v.Data) != small || v.Size != len(small) {
			t.Error(tc, v.Type, err)
		}
	}
	for _, from := range []int{0, picturePart, 10<<20 - picturePart} {
		if v, err := show("both", "api/large.png", from); err != nil || len(v.Data) != picturePart || v.Size != 10<<20 {
			t.Error(from, len(v.Data), err)
		}
	}
	for _, tc := range [][2]string{
		{"one", outside}, {"one", "../" + filepath.Base(other) + "/shot.png"}, {"one", "docs/../../" + filepath.Base(other) + "/shot.png"},
		{"one", "link.png"}, {"one", "twin.png"}, {"one", "away/shot.png"}, {"one", ".env/shot.png"}, {"one", ".git/shot.png"}, {"one", "secret.key"},
		{"one", "notes.png"}, {"one", "drawing.svg"}, {"one", "huge.png"}, {"one", "missing.png"}, {"one", "docs"}, {"one", ""},
		{"one", "https://example.com/shot.png"}, {"one", "api/large.png"}, {"both", "docs/shot one.png"}, {"both", "api"}, {"both", "other/large.png"},
		{"gone", "docs/shot one.png"},
	} {
		if v, err := show(tc[0], tc[1], 0); !errors.Is(err, denied) || v.Data != nil {
			t.Error(tc, len(v.Data), err)
		}
	}
	if _, err := show("one", "docs/shot one.png", len(small)); !errors.Is(err, invalid) {
		t.Error(err)
	}
}
