package trackers

import (
	"fmt"
	"html"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	issueKeyRe    = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,63}-[1-9][0-9]{0,19}$`)
	mediaUUIDRe   = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	locationUUID  = regexp.MustCompile(`/file/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:/|$)`)
	htmlTagRe     = regexp.MustCompile(`<[^>]+>`)
	htmlMediaID   = regexp.MustCompile(`(?:data-media-services-id=["']|/media/file/)([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})`)
	htmlAttachID  = regexp.MustCompile(`(?:/attachment/content/|/secure/attachment/|data-attachment-id=["'])([1-9][0-9]{0,19})`)
	htmlAttachNam = regexp.MustCompile(`(?:data-attachment-name|alt|title)=["']([^"']+)["']`)
)

// longestAddress is the longest address of a link. No text in Jira has room for a longer one.
const longestAddress = 32768

// safeWebURL accepts only absolute HTTP or HTTPS URLs without embedded credentials.
func safeWebURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > longestAddress {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	return u.String()
}

// cardLabel produces a concise readable label for a Jira Smart Link URL.
func cardLabel(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	if key := jiraKeyFromURL(u); key != "" {
		return key
	}
	p := strings.Trim(u.Path, "/")
	if p == "" {
		return u.Host
	}
	if last := path.Base(p); last != "" && last != "." && last != "/" {
		if decoded, err := url.PathUnescape(last); err == nil && len(decoded) <= 80 {
			return u.Host + " / " + decoded
		}
	}
	return u.Host
}

// jiraKeyFromURL extracts a Jira issue key from standard Jira Cloud issue URLs.
func jiraKeyFromURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	if selected := u.Query().Get("selectedIssue"); issueKeyRe.MatchString(selected) {
		return selected
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	for i := 0; i+1 < len(parts); i++ {
		if (parts[i] == "browse" || parts[i] == "issues") && issueKeyRe.MatchString(parts[i+1]) {
			return parts[i+1]
		}
	}
	return ""
}

// mediaMap resolves Jira ADF media identifiers (numeric IDs, Media Services UUIDs, and filenames)
// strictly to verified attachments belonging to the same issue.
type mediaMap struct {
	files  []File
	byID   map[string]File
	byUUID map[string]File
	byName map[string]File
	uuidOf map[string]string
}

func newMediaMap(list []File, rendered ...string) *mediaMap {
	m := &mediaMap{
		files:  list,
		byID:   make(map[string]File, len(list)),
		byUUID: map[string]File{},
		byName: make(map[string]File, len(list)),
		uuidOf: map[string]string{},
	}
	counts := make(map[string]int, len(list))
	for _, f := range list {
		m.byID[f.ID] = f
		counts[strings.ToLower(f.Name)]++
	}
	for _, f := range list {
		key := strings.ToLower(f.Name)
		if counts[key] == 1 {
			m.byName[key] = f
		}
	}
	for _, snippet := range rendered {
		m.learnHTML(snippet)
	}
	return m
}

func (m *mediaMap) record(uuid string, f File) {
	u := strings.ToLower(uuid)
	m.byUUID[u] = f
	m.uuidOf[f.ID] = u
}

// learnHTML extracts media-UUID -> attachment mappings from Jira's renderedFields/renderedBody HTML
// without executing or forwarding any HTML.
func (m *mediaMap) learnHTML(snippet string) {
	if snippet == "" || len(m.files) == 0 {
		return
	}
	for _, tag := range htmlTagRe.FindAllString(snippet, 512) {
		um := htmlMediaID.FindStringSubmatch(tag)
		if um == nil {
			continue
		}
		uuid := strings.ToLower(um[1])
		if am := htmlAttachID.FindStringSubmatch(tag); am != nil {
			if f, ok := m.byID[am[1]]; ok {
				m.record(uuid, f)
				continue
			}
		}
		if nm := htmlAttachNam.FindStringSubmatch(tag); nm != nil {
			name := strings.ToLower(strings.TrimSpace(html.UnescapeString(nm[1])))
			if f, ok := m.byName[name]; ok {
				m.record(uuid, f)
			}
		}
	}
}

func (m *mediaMap) resolve(id, alt string) (File, bool) {
	if m == nil {
		return File{}, false
	}
	if id != "" {
		if f, ok := m.byID[id]; ok {
			return f, true
		}
		if f, ok := m.byUUID[strings.ToLower(id)]; ok {
			return f, true
		}
	}
	if name := strings.ToLower(strings.TrimSpace(alt)); name != "" {
		if f, ok := m.byName[name]; ok {
			return f, true
		}
	}
	return File{}, false
}

// unresolvedMediaUUIDs finds file media UUIDs in docs that are not yet resolved in m.
func (m *mediaMap) unresolvedMediaUUIDs(docs ...adf) map[string]bool {
	missing := map[string]bool{}
	var visit func(a adf, depth int)
	visit = func(a adf, depth int) {
		if depth > 64 {
			return
		}
		if a.Type == "media" || a.Type == "mediaInline" {
			kind, _ := a.Attrs["type"].(string)
			id, _ := a.Attrs["id"].(string)
			alt, _ := a.Attrs["alt"].(string)
			if (kind == "" || kind == "file") && mediaUUIDRe.MatchString(id) {
				if _, ok := m.resolve(id, alt); !ok {
					missing[strings.ToLower(id)] = true
				}
			}
		}
		for _, child := range a.Content {
			visit(child, depth+1)
		}
	}
	for _, d := range docs {
		visit(d, 0)
	}
	return missing
}

// fillMediaUUIDs probes Jira attachment redirect headers only when an ADF document references
// Media Services UUIDs that renderedFields and filename matching could not resolve.
func (c *client) fillMediaUUIDs(m *mediaMap, docs ...adf) {
	if c.Provider != "jira" || m == nil || len(m.files) == 0 {
		return
	}
	missing := m.unresolvedMediaUUIDs(docs...)
	if len(missing) == 0 {
		return
	}
	var candidates []File
	for _, f := range m.files {
		if m.uuidOf[f.ID] == "" {
			candidates = append(candidates, f)
		}
		if len(candidates) >= 20 {
			break
		}
	}
	if len(candidates) == 0 {
		return
	}
	var mu sync.Mutex
	var reads []func()
	for _, f := range candidates {
		file := f
		reads = append(reads, func() {
			uuid := c.mediaUUID(file.ID)
			if uuid == "" {
				return
			}
			mu.Lock()
			m.record(uuid, file)
			mu.Unlock()
		})
	}
	together(reads...)
}

// mediaUUID inspects the 303 redirect target of Jira's attachment content endpoint to discover
// the Atlassian Media Services UUID without downloading the binary or following redirects.
func (c *client) mediaUUID(fileID string) string {
	if c.Provider != "jira" || !number.MatchString(fileID) || c.ctx.Err() != nil {
		return ""
	}
	if !c.memory.pausedUntil(c.Binding).IsZero() {
		return ""
	}
	host := c.Host
	pathStr := "/rest/api/3/attachment/content/" + fileID
	if c.Method == "signin" {
		if err := c.signInCredential(); err != nil {
			return ""
		}
		if !cloudID.MatchString(c.CloudID) || !site.MatchString(c.Host) {
			return ""
		}
		host = "api.atlassian.com"
		pathStr = "/ex/jira/" + c.CloudID + pathStr
	}
	req, err := http.NewRequestWithContext(c.ctx, http.MethodGet, "https://"+host+pathStr, nil)
	if err != nil {
		return ""
	}
	if c.Method == "signin" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	} else {
		req.SetBasicAuth(c.Email, c.Token)
	}
	h := http.Client{
		Transport:     c.transport,
		Timeout:       10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := h.Do(req)
	if err != nil {
		return ""
	}
	_ = res.Body.Close()
	if res.StatusCode < 300 || res.StatusCode >= 400 {
		return ""
	}
	loc := res.Header.Get("Location")
	u, err := url.Parse(loc)
	if err != nil || u.Scheme != "https" {
		return ""
	}
	hname := strings.ToLower(u.Hostname())
	if hname != "api.media.atlassian.com" && !strings.HasSuffix(hname, ".atlassian.net") && !strings.HasSuffix(hname, ".atlassian.com") {
		return ""
	}
	match := locationUUID.FindStringSubmatch(u.Path)
	if match == nil {
		return ""
	}
	return match[1]
}

// jiraStatusTone maps Jira ADF status lozenge colors to GateRook semantic tones.
func jiraStatusTone(color string) string {
	switch strings.ToLower(strings.TrimSpace(color)) {
	case "purple":
		return "brand"
	case "blue":
		return "info"
	case "red":
		return "danger"
	case "yellow":
		return "warning"
	case "green":
		return "success"
	default:
		return "neutral"
	}
}

// jiraPanelTone maps Jira ADF panelType values to GateRook panel tones.
func jiraPanelTone(panelType string) string {
	switch strings.ToLower(strings.TrimSpace(panelType)) {
	case "note":
		return "note"
	case "warning":
		return "warning"
	case "success", "tip":
		return "success"
	case "error":
		return "danger"
	case "custom":
		return "custom"
	default:
		return "info"
	}
}

// jiraColorTone maps Jira's standard palette hex colors (foreground text and pastel highlights)
// to accessible semantic tones across all 4 themes.
func jiraColorTone(hex string) string {
	h := strings.ToLower(strings.TrimSpace(hex))
	if len(h) != 7 || h[0] != '#' {
		return ""
	}
	var r, g, b int
	if _, err := fmt.Sscanf(h[1:], "%02x%02x%02x", &r, &g, &b); err != nil {
		return ""
	}
	// Ignore near-black and near-white so default theme text contrast is preserved.
	if (r < 35 && g < 35 && b < 35) || (r > 248 && g > 248 && b > 248) {
		return ""
	}
	hi := max(r, g, b)
	lo := min(r, g, b)
	if hi-lo < 15 {
		return "muted"
	}
	switch hi {
	case r:
		if (g-lo)*2 >= (r-lo) {
			return "warning"
		}
		if b > g+15 {
			return "brand"
		}
		return "danger"
	case g:
		if b > r+15 {
			return "info"
		}
		return "success"
	default:
		if r > g+10 {
			return "brand"
		}
		return "info"
	}
}
