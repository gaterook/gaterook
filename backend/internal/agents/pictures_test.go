package agents

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
)

func testPicture(t *testing.T) Picture {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, 16, 16))); err != nil {
		t.Fatal(err)
	}
	return Picture{Type: "image/png", Data: b.Bytes()}
}

func TestPicturesFollowTheText(t *testing.T) {
	req := Request{Prompt: "Look", Pictures: []Picture{{"image/png", []byte("one")}, {"image/webp", []byte("two")}}}
	for name, tc := range map[string]struct {
		content any
		want    string
	}{
		"Claude":      {claudeContent(req), `[{"text":"Look","type":"text"},{"source":{"data":"b25l","media_type":"image/png","type":"base64"},"type":"image"},{"source":{"data":"dHdv","media_type":"image/webp","type":"base64"},"type":"image"}]`},
		"Claude text": {claudeContent(Request{Prompt: "Look"}), `"Look"`},
		"Codex":       {codexInput(req), `[{"text":"Look","type":"text"},{"type":"image","url":"data:image/png;base64,b25l"},{"type":"image","url":"data:image/webp;base64,dHdv"}]`},
		"ACP":         {acpPrompt("Look", req.Pictures), `[{"text":"Look","type":"text"},{"data":"b25l","mimeType":"image/png","type":"image"},{"data":"dHdv","mimeType":"image/webp","type":"image"}]`},
	} {
		if got, err := json.Marshal(tc.content); err != nil || string(got) != tc.want {
			t.Errorf("%s: %s %v", name, got, err)
		}
	}
	if err := Run(t.Context(), Request{Once: true, Agent: "codex", Prompt: "Look", Pictures: req.Pictures}, func(Event) {}); err != invalid {
		t.Fatal("a single answer with a picture", err)
	}
}

// The signed apps hand a picture on to the model.
func TestCodexSeesPictures(t *testing.T) {
	var log report
	req := log.request(nil)
	req.Directories, req.Pictures = []string{temp(t)}, []Picture{testPicture(t)}
	var seen string
	if err := signedCodexTurn(t.Context(), t, req, log.emit, func(input string) fields {
		seen = input
		return codexText("A square.")
	}); err != nil || !strings.Contains(seen, `"input_image"`) || !strings.Contains(seen, "data:image/png;base64,"+base64.StdEncoding.EncodeToString(req.Pictures[0].Data)) || !slices.Contains(log.main, "A square.") {
		t.Fatal(err, log.main, seen)
	}
}

func TestClaudeSeesPictures(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_CLAUDE") != "1" {
		t.Skip("requires a signed Claude Code installation")
	}
	var log report
	req := log.request(nil)
	req.Pictures = []Picture{testPicture(t)}
	var mu sync.Mutex
	var seen strings.Builder
	_, turn := signedClaudeTurn(t, temp(t), req, log.emit, func(w http.ResponseWriter, r *http.Request) {
		var body bytes.Buffer
		body.ReadFrom(r.Body)
		mu.Lock()
		seen.Write(body.Bytes())
		mu.Unlock()
		r.Body = io.NopCloser(&body)
		claudeModelStub(w, r, fields{"type": "text", "text": "A square."})
	})
	if err := ends(t, turn); err != nil || !slices.Contains(log.main, "A square.") {
		t.Fatal(err, log.main)
	}
	mu.Lock()
	defer mu.Unlock()
	if text := seen.String(); !strings.Contains(text, `"media_type":"image/png"`) || !strings.Contains(text, base64.StdEncoding.EncodeToString(req.Pictures[0].Data)) {
		t.Fatal("the model got no picture", len(text))
	}
}
