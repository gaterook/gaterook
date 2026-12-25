package trackers

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"slices"
	"strings"
	"time"
)

// tooLarge means that the site takes only smaller files.
var tooLarge = errors.New("FILE_TOO_LARGE")

// File is an attachment of a Jira ticket.
type File struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Size int64  `json:"size"`
	Type string `json:"type,omitempty"`
}

// Upload is a file that the person adds to a ticket.
type Upload struct {
	Name string
	Size int64
	Open func() (io.ReadCloser, error)
}

// maxFiles is how many attachments of one ticket GateRook lists. The latest ones count.
const maxFiles = 100

type jiraFile struct {
	ID, Filename, MimeType string
	Size                   int64
}

func files(list []jiraFile) []File {
	var out []File
	for _, f := range list {
		if number.MatchString(f.ID) && f.Filename != "" && f.Size >= 0 {
			kind, _, _ := strings.Cut(f.MimeType, ";")
			out = append(out, File{f.ID, f.Filename, f.Size, kind})
		}
	}
	// Later attachments have larger ids.
	slices.SortFunc(out, func(a, b File) int {
		if len(a.ID) != len(b.ID) {
			return len(a.ID) - len(b.ID)
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out[max(0, len(out)-maxFiles):]
}

// Attach adds files to a ticket, one after the other. It returns what became of each of them.
func Attach(ctx context.Context, bindings []Binding, id string, uploads []Upload) ([]error, error) {
	return live(ctx).upload(bindings, id, uploads)
}

// Download reads one attachment of a ticket that has at most limit bytes.
func Download(ctx context.Context, bindings []Binding, id, file string, limit int64) ([]byte, error) {
	c := live(ctx)
	c.readOnly = true
	return c.download(bindings, id, file, limit)
}

// DownloadTo streams one verified Jira attachment directly into dst up to limit bytes.
func DownloadTo(ctx context.Context, bindings []Binding, id, file string, limit int64, dst io.Writer) (File, error) {
	c := live(ctx)
	c.readOnly = true
	return c.downloadTo(bindings, id, file, limit, dst)
}

// holder opens the ticket for work with its files. GitHub takes and gives them only on its own page. The ticket is
// read again, because it can have moved to a project that the person did not choose.
func (c *client) holder(bindings []Binding, id string) (Issue, error) {
	if err := c.resolve(id, bindings); err != nil {
		return Issue{}, err
	}
	if c.Provider != "jira" {
		return Issue{}, refused
	}
	return c.issue(false)
}

func (c *client) upload(bindings []Binding, id string, uploads []Upload) ([]error, error) {
	if _, err := c.holder(bindings, id); err != nil {
		return nil, err
	}
	results := make([]error, len(uploads))
	for n, f := range uploads {
		results[n] = c.attach(f)
	}
	return results, nil
}

func (c *client) attach(f Upload) error {
	data, err := f.Open()
	if err != nil {
		return err
	}
	defer data.Close()
	var form bytes.Buffer
	w := multipart.NewWriter(&form)
	if _, err := w.CreateFormFile("file", f.Name); err != nil {
		return invalid
	}
	head := form.Len()
	if err := w.Close(); err != nil {
		return invalid
	}
	frame := form.Bytes()
	var added []jiraFile
	err = c.exchange("POST", c.path()+"/attachments", &payload{
		Reader: io.MultiReader(bytes.NewReader(frame[:head]), io.LimitReader(data, f.Size), bytes.NewReader(frame[head:])),
		kind:   w.FormDataContentType(),
		size:   int64(len(frame)) + f.Size,
	}, &added)
	if err == nil && (len(added) != 1 || !number.MatchString(added[0].ID)) {
		return unknown
	}
	return err
}

func (c *client) download(bindings []Binding, id, file string, limit int64) ([]byte, error) {
	issue, err := c.holder(bindings, id)
	if err != nil {
		return nil, err
	}
	at := slices.IndexFunc(issue.Files, func(f File) bool { return f.ID == file })
	if at < 0 {
		return nil, denied
	}
	if issue.Files[at].Size > min(limit, maxReply-1) {
		return nil, tooLarge
	}
	var data []byte
	if err := c.call("GET", "/rest/api/3/attachment/content/"+file+"?redirect=false", nil, &data); err != nil {
		return nil, err
	}
	if int64(len(data)) != issue.Files[at].Size {
		return nil, unavailable
	}
	return data, nil
}

func (c *client) downloadTo(bindings []Binding, id, file string, limit int64, dst io.Writer) (File, error) {
	issue, err := c.holder(bindings, id)
	if err != nil {
		return File{}, err
	}
	at := slices.IndexFunc(issue.Files, func(f File) bool { return f.ID == file })
	if at < 0 {
		return File{}, denied
	}
	meta := issue.Files[at]
	if meta.Size > limit {
		return File{}, tooLarge
	}
	if c.ctx.Err() != nil {
		return File{}, errors.New("CANCELLED")
	}
	if !c.memory.pausedUntil(c.Binding).IsZero() {
		return File{}, rateLimited
	}
	host := c.Host
	pathStr := "/rest/api/3/attachment/content/" + file + "?redirect=false"
	if c.Method == "signin" {
		if err := c.signInCredential(); err != nil {
			return File{}, err
		}
		if !cloudID.MatchString(c.CloudID) || !site.MatchString(c.Host) {
			return File{}, denied
		}
		host = "api.atlassian.com"
		pathStr = "/ex/jira/" + c.CloudID + pathStr
	}
	req, err := http.NewRequestWithContext(c.ctx, http.MethodGet, "https://"+host+pathStr, nil)
	if err != nil {
		return File{}, invalid
	}
	if c.Method == "signin" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	} else {
		req.SetBasicAuth(c.Email, c.Token)
	}
	h := http.Client{
		Transport:     c.transport,
		Timeout:       (&payload{size: meta.Size}).patience(),
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := h.Do(req)
	if err != nil {
		return File{}, contextFailure(c.ctx, unavailable)
	}
	defer res.Body.Close()
	if wait, limited := refusal(c.Provider, res); limited {
		c.memory.pause(c.Binding, wait)
		return File{}, rateLimited
	}
	if res.StatusCode == http.StatusUnauthorized || stranger(res) {
		c.memory.distrust(c.grant)
		if c.Method == "signin" {
			return File{}, denied
		}
		return File{}, authRequired
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusGone || (res.StatusCode >= 300 && res.StatusCode < 400) {
			c.memory.distrust(c.grant)
			return File{}, denied
		}
		return File{}, unavailable
	}
	written, err := io.Copy(dst, io.LimitReader(res.Body, meta.Size+1))
	if err != nil || written != meta.Size {
		return File{}, unavailable
	}
	return meta, nil
}

// payload is the body of a request.
type payload struct {
	io.Reader
	kind string
	size int64
}

// patience is how long a request can take. Files need time to get through a slow connection.
func (p *payload) patience() time.Duration {
	if p == nil {
		return 20 * time.Second
	}
	return 20*time.Second + time.Duration(p.size/(128<<10))*time.Second
}
