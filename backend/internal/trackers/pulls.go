package trackers

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// PullTarget only describes a same-repository publication. The workspace
// derives the repository and source from the reviewed checkout. The remote
// branch must already exist. No API in this adapter updates a Git reference.
type PullTarget struct {
	BindingID string `json:"bindingId"`
	Scope     string `json:"scope"`
	Head      string `json:"head"`
	HeadSHA   string `json:"headSHA"`
	Base      string `json:"base"`
	BaseSHA   string `json:"baseSHA"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Draft     bool   `json:"draft"`
}

type PullPreview struct {
	PullTarget
	Account string `json:"account"`
	URL     string `json:"url"`
	Number  int    `json:"number"`
}

// PreviewPull resolves the current GitHub binding and the base SHA if omitted.
// Number and URL identify an existing open PR for this exact pair of refs.
func PreviewPull(ctx context.Context, bindings []Binding, target PullTarget) (PullPreview, error) {
	return (&client{ctx: ctx, transport: direct}).pull(bindings, target, false)
}

// CreatePull is called only after desktop confirmation. It requires the binding
// and both commit IDs from the preview. Never replay an uncertain POST.
func CreatePull(ctx context.Context, bindings []Binding, target PullTarget) (PullPreview, error) {
	return (&client{ctx: ctx, transport: direct}).pull(bindings, target, true)
}

var (
	branchName = regexp.MustCompile("^[A-Za-z0-9_][A-Za-z0-9._/-]{0,254}$")
	oid        = regexp.MustCompile("^[0-9a-f]{40}$")
	conflict   = errors.New("CONFLICT")
)

func safeBranch(name string) bool {
	if !branchName.MatchString(name) || name == "HEAD" || strings.Contains(name, "..") || strings.HasPrefix(name, "refs/") {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".") || strings.HasSuffix(part, ".lock") {
			return false
		}
	}
	return true
}

type pullSide struct {
	Ref, SHA string
	Repo     struct {
		ID       json.Number
		FullName string `json:"full_name"`
	}
}
type pullResponse struct {
	Number             int
	Title, Body, State string
	Draft              *bool
	User               person
	Head, Base         pullSide
}

func (c *client) matches(p pullResponse, t PullTarget) bool {
	return p.Number > 0 && p.State == "open" && p.Draft != nil &&
		p.Head.Ref == t.Head && p.Head.SHA == t.HeadSHA && p.Base.Ref == t.Base && p.Base.SHA == t.BaseSHA &&
		p.Head.Repo.ID.String() == c.container && p.Base.Repo.ID.String() == c.container &&
		strings.EqualFold(p.Head.Repo.FullName, c.scope) && strings.EqualFold(p.Base.Repo.FullName, c.scope)
}

func (c *client) remoteRef(name, expected string) (string, error) {
	var ref struct {
		Ref    string
		Object struct{ Type, SHA string }
	}
	err := c.call("GET", "/repos/"+c.scope+"/git/ref/heads/"+name, nil, &ref)
	if err != nil {
		return "", err
	}
	if ref.Ref != "refs/heads/"+name || ref.Object.Type != "commit" ||
		!oid.MatchString(ref.Object.SHA) || expected != "" && ref.Object.SHA != expected {
		return "", stale
	}
	return ref.Object.SHA, nil
}

func (c *client) refs(t *PullTarget) error {
	var err error
	if t.BaseSHA, err = c.remoteRef(t.Base, t.BaseSHA); err != nil {
		return err
	}
	if _, err = c.remoteRef(t.Head, t.HeadSHA); err != nil {
		return err
	}
	if t.BaseSHA == t.HeadSHA {
		return conflict
	}
	return nil
}

func (c *client) pull(bindings []Binding, t PullTarget, create bool) (PullPreview, error) {
	if !validScope("github", t.Scope) || !safeBranch(t.Head) || !safeBranch(t.Base) || t.Head == t.Base ||
		!oid.MatchString(t.HeadSHA) || (create || t.BaseSHA != "") && !oid.MatchString(t.BaseSHA) ||
		create && (t.BindingID == "" || strings.TrimSpace(t.Title) == "") ||
		utf8.RuneCountInString(t.Title) > 256 || strings.ContainsAny(t.Title, "\r\n\x00") ||
		utf8.RuneCountInString(t.Body) > 32000 || strings.ContainsRune(t.Body, 0) {
		return PullPreview{}, invalid
	}
	t.Scope = strings.ToLower(t.Scope)
	var id string
	for _, b := range bindings {
		if b.Provider != "github" || b.Pending || !slices.Contains(b.Scopes, t.Scope) {
			continue
		}
		if id != "" || t.BindingID != "" && b.ID != t.BindingID {
			return PullPreview{}, denied
		}
		id = b.ID
	}
	if id == "" {
		return PullPreview{}, denied
	}
	if err := c.bind(id, bindings); err != nil {
		return PullPreview{}, err
	}
	if err := c.selectScope(t.Scope, false); err != nil {
		return PullPreview{}, err
	}
	t.BindingID = id
	path := "/repos/" + t.Scope + "/pulls"
	owner, _, _ := strings.Cut(t.Scope, "/")
	params := url.Values{"state": {"open"}, "head": {owner + ":" + t.Head}, "base": {t.Base}, "per_page": {"2"}}
	var existing []pullResponse
	if err := c.call("GET", path+"?"+params.Encode(), nil, &existing); err != nil {
		return PullPreview{}, err
	}
	if existing == nil || len(existing) > 1 {
		return PullPreview{}, conflict
	}
	if err := c.refs(&t); err != nil {
		return PullPreview{}, err
	}
	result := PullPreview{PullTarget: t, Account: c.Account.Account}
	var p pullResponse
	posted := false
	if len(existing) == 1 {
		p = existing[0]
		if !c.matches(p, t) {
			return PullPreview{}, conflict
		}
	} else if !create {
		return result, nil
	} else {
		payload := map[string]any{"head": t.Head, "base": t.Base, "title": t.Title, "body": t.Body, "draft": t.Draft}
		if err := c.call("POST", path, payload, &p); err != nil {
			return PullPreview{}, err
		}
		posted = true
		if !c.matches(p, t) {
			return PullPreview{}, unknown
		}
	}
	var current pullResponse
	err := c.call("GET", path+"/"+strconv.Itoa(p.Number), nil, &current)
	if err != nil || !c.matches(current, t) || current.Number != p.Number {
		if posted {
			return PullPreview{}, unknown
		}
		if err != nil {
			return PullPreview{}, err
		}
		return PullPreview{}, stale
	}
	if posted {
		// GitHub's create API has no compare-and-set parameter. Re-read both
		// branches and actor before returning any success to the caller.
		if current.User.identity() != c.Principal || *current.Draft != t.Draft ||
			current.Title != t.Title || current.Body != t.Body || c.refs(&t) != nil {
			return PullPreview{}, unknown
		}
	} else if create && (*current.Draft != t.Draft || current.Title != t.Title || current.Body != t.Body) {
		return PullPreview{}, conflict
	}
	result.Title, result.Body, result.Draft = current.Title, current.Body, *current.Draft
	result.Number = current.Number
	// Never pass through an arbitrary URL from a provider response.
	result.URL = "https://github.com/" + c.scope + "/pull/" + strconv.Itoa(current.Number)
	return result, nil
}
