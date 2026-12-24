package trackers

import (
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func contents(text string) func() (io.ReadCloser, error) {
	return func() (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(text)), nil }
}

func TestFilesGoToTheTicket(t *testing.T) {
	f, bindings := jiraFixture(t)
	type part struct{ name, text string }
	got := []part{}
	rt := transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/rest/api/3/issue/67/attachments" {
			return f.RoundTrip(r)
		}
		if user, token, _ := r.BasicAuth(); r.Method != "POST" || r.URL.Host != "example.atlassian.net" || user != "test@example.org" || token != "sandbox" {
			t.Error("a file goes elsewhere or as somebody else")
		}
		// Jira refuses a form without this header.
		if r.Header.Get("X-Atlassian-Token") != "no-check" {
			t.Error("Jira takes this for the form of a web page")
		}
		body, err := io.ReadAll(r.Body)
		if err != nil || int64(len(body)) != r.ContentLength {
			t.Errorf("%d bytes instead of %d: %v", len(body), r.ContentLength, err)
		}
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		file, header, err := r.FormFile("file")
		if err != nil {
			t.Fatal(err)
		}
		text, _ := io.ReadAll(file)
		got = append(got, part{header.Filename, string(text)})
		if header.Filename == "huge.zip" {
			return &http.Response{StatusCode: 413, Body: io.NopCloser(strings.NewReader("{}"))}, nil
		}
		return ok(`[{"id":"91","filename":"x"}]`)
	})
	changed := errors.New("FILE_CHANGED")
	c := &client{ctx: t.Context(), transport: rt}
	results, err := c.upload(bindings, "j.12.67.67", []Upload{
		{"Снимок \"1\".png", 3, contents("abc")},
		{"huge.zip", 4, contents("much")},
		{"gone.txt", 1, func() (io.ReadCloser, error) { return nil, changed }},
		{"notes.md", 5, contents("notes")},
	})
	if err != nil || !slices.Equal(results, []error{nil, tooLarge, changed, nil}) {
		t.Fatal(results, err)
	}
	if want := []part{{"Снимок \"1\".png", "abc"}, {"huge.zip", "much"}, {"notes.md", "notes"}}; !slices.Equal(got, want) {
		t.Fatal(got)
	}
}

func TestFilesStayAwayFromOtherTickets(t *testing.T) {
	f, bindings := jiraFixture(t)
	untouched := func(name string, bindings []Binding, id string, c *client, want error) {
		t.Helper()
		file := Upload{"a.txt", 1, func() (io.ReadCloser, error) { t.Error(name + ": a file was read"); return nil, denied }}
		if _, err := c.upload(bindings, id, []Upload{file}); !errors.Is(err, want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	fresh := func() *client { return &client{ctx: t.Context(), transport: f} }
	untouched("another project", bindings, "j.13.67.67", fresh(), denied)
	untouched("another account", bindings, "k.12.67.67", fresh(), denied)
	f.fields["project"] = map[string]string{"id": "13", "key": "OPS", "name": "Operations"}
	untouched("a ticket that moved away", bindings, "j.12.67.67", fresh(), denied)

	github := []Binding{{Account: Account{ID: "b", Host: "github.com", Provider: "github", Scopes: []string{"example/app"}}, Principal: "42", Token: "sandbox", Containers: map[string]string{"example/app": "3"}}}
	c := fresh()
	c.transport = transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/user":
			return ok(`{"login":"demo","id":42}`)
		case "/repos/example/app":
			return ok(`{"id":3,"full_name":"example/app"}`)
		}
		t.Error("asked GitHub for " + r.URL.Path)
		return nil, denied
	})
	untouched("GitHub", github, "b.3.45.7", c, refused)

	reader := fresh()
	reader.readOnly = true
	f.fields["project"] = map[string]string{"id": "12", "key": "APP", "name": "Application"}
	results, err := reader.upload(bindings, "j.12.67.67", []Upload{{"a.txt", 1, contents("a")}})
	if err != nil || !errors.Is(results[0], denied) {
		t.Error("a client that only reads has changed a ticket", results, err)
	}
}

func TestFilesOfATicket(t *testing.T) {
	f, bindings := jiraFixture(t)
	f.fields["attachment"] = []any{
		map[string]any{"id": "101", "filename": "later.zip", "mimeType": "application/zip", "size": 9},
		map[string]any{"id": "99", "filename": "screen.png", "mimeType": "image/png; charset=binary", "size": 3},
		map[string]any{"id": "../7", "filename": "x", "size": 3},
	}
	result, err := execute(t, f.RoundTrip, bindings, "issue.get", args{"id": "j.12.67.67"})
	if err != nil {
		t.Fatal(err)
	}
	want := []File{{"99", "screen.png", 3, "image/png"}, {"101", "later.zip", 9, "application/zip"}}
	if got := result.View.(Issue).Files; !slices.Equal(got, want) {
		t.Fatal(got)
	}
	answer := "png"
	rt := transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/rest/api/3/attachment/content/99" {
			if r.URL.RawQuery != "redirect=false" || r.Header.Get("Accept") != "" {
				t.Error("Jira answers this with an address elsewhere")
			}
			return ok(answer)
		}
		return f.RoundTrip(r)
	})
	read := func(file string, limit int64) (string, error) {
		c := &client{ctx: t.Context(), transport: rt, readOnly: true}
		data, err := c.download(bindings, "j.12.67.67", file, limit)
		return string(data), err
	}
	if data, err := read("99", 3); data != "png" || err != nil {
		t.Fatal(data, err)
	}
	if _, err := read("99", 2); !errors.Is(err, tooLarge) {
		t.Error("read a file over the limit", err)
	}
	if _, err := read("100", 100); !errors.Is(err, denied) {
		t.Error("read a file of another ticket", err)
	}
	answer = "part"
	if _, err := read("99", 3); !errors.Is(err, unavailable) {
		t.Error("took another file for this one", err)
	}
}
