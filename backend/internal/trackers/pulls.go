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
	// State is "open", "merged" or "closed" for a pull request that exists.
	State string `json:"state,omitempty"`
	// Method is how this repository merges: "merge", "squash" or "rebase".
	Method string `json:"method,omitempty"`
	// Shared is the newest commit that a new pull request has in common with its base.
	Shared string `json:"-"`
	// Earlier counts the commits before the reviewed ones that its base does not have.
	Earlier int `json:"earlier,omitempty"`
}

// PullRef names a pull request that the workspace opened. The number comes from
// its own record, the repository and the branch from the reviewed checkout. An
// action also carries what the person confirmed: the commit, the branch that
// receives it and the method.
type PullRef struct {
	Scope, Head, HeadSHA, Base, Method string
	Number                             int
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

// ReadPull returns what GitHub has now.
func ReadPull(ctx context.Context, bindings []Binding, ref PullRef) (PullPreview, error) {
	return (&client{ctx: ctx, transport: direct}).readPull(bindings, ref)
}

// MergePull and DraftPull are called only after desktop confirmation. They act
// on the confirmed commit alone. Never replay an uncertain answer.
func MergePull(ctx context.Context, bindings []Binding, ref PullRef) (PullPreview, error) {
	return (&client{ctx: ctx, transport: direct}).mergePull(bindings, ref)
}

func DraftPull(ctx context.Context, bindings []Binding, ref PullRef) (PullPreview, error) {
	return (&client{ctx: ctx, transport: direct}).draftPull(bindings, ref)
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
	NodeID             string `json:"node_id"`
	Title, Body, State string
	Draft, Merged      *bool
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

// shared returns the newest commit that both sides of a pull request have.
func (c *client) shared(t PullTarget) (string, error) {
	var v struct {
		MergeBase struct{ SHA string } `json:"merge_base_commit"`
	}
	// Only the first page lists the files, and it can be large.
	if err := c.call("GET", "/repos/"+c.scope+"/compare/"+t.BaseSHA+"..."+t.HeadSHA+"?per_page=1&page=2", nil, &v); err != nil {
		return "", err
	}
	if !oid.MatchString(v.MergeBase.SHA) {
		return "", unavailable
	}
	return v.MergeBase.SHA, nil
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
	if err := c.selectRepository(bindings, t.Scope, t.BindingID); err != nil {
		return PullPreview{}, err
	}
	t.BindingID = c.ID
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
		var err error
		result.Shared, err = c.shared(t)
		return result, err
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
	result.Number, result.URL, result.State = current.Number, c.pullURL(current.Number), "open"
	return result, nil
}

// Never pass through an arbitrary URL from a provider response.
func (c *client) pullURL(number int) string {
	return "https://github.com/" + c.scope + "/pull/" + strconv.Itoa(number)
}

// selectRepository takes the one verified account that has this repository.
func (c *client) selectRepository(bindings []Binding, scope, binding string) error {
	var id string
	for _, b := range bindings {
		if b.Provider != "github" || b.Pending || !slices.Contains(b.Scopes, scope) {
			continue
		}
		if id != "" || binding != "" && b.ID != binding {
			return denied
		}
		id = b.ID
	}
	if id == "" {
		return denied
	}
	if err := c.bind(id, bindings); err != nil {
		return err
	}
	return c.selectScope(scope, false)
}

// openedPull reads one pull request of this repository by its number. A number
// that belongs to other work, or to a fork, is refused.
func (c *client) openedPull(ref PullRef) (pullResponse, error) {
	var p pullResponse
	if err := c.call("GET", "/repos/"+c.scope+"/pulls/"+strconv.Itoa(ref.Number), nil, &p); err != nil {
		return p, err
	}
	if p.Number != ref.Number || p.NodeID == "" || p.Draft == nil || p.Merged == nil || p.State != "closed" && (p.State != "open" || *p.Merged) ||
		p.Head.Ref != ref.Head || !oid.MatchString(p.Head.SHA) || !safeBranch(p.Base.Ref) ||
		p.Head.Repo.ID.String() != c.container || p.Base.Repo.ID.String() != c.container ||
		!strings.EqualFold(p.Head.Repo.FullName, c.scope) || !strings.EqualFold(p.Base.Repo.FullName, c.scope) {
		return p, conflict
	}
	return p, nil
}

func (c *client) shown(p pullResponse) PullPreview {
	state := p.State
	if *p.Merged {
		state = "merged"
	}
	return PullPreview{
		PullTarget: PullTarget{BindingID: c.ID, Scope: c.scope, Head: p.Head.Ref, HeadSHA: p.Head.SHA, Base: p.Base.Ref, BaseSHA: p.Base.SHA, Title: p.Title, Body: p.Body, Draft: *p.Draft},
		Account:    c.Account.Account, URL: c.pullURL(p.Number), Number: p.Number, State: state, Method: c.mergeMethod,
	}
}

func (c *client) readPull(bindings []Binding, ref PullRef) (PullPreview, error) {
	ref.Scope = strings.ToLower(ref.Scope)
	if !validScope("github", ref.Scope) || !safeBranch(ref.Head) || ref.Number <= 0 {
		return PullPreview{}, invalid
	}
	if err := c.selectRepository(bindings, ref.Scope, ""); err != nil {
		return PullPreview{}, err
	}
	p, err := c.openedPull(ref)
	if err != nil {
		return PullPreview{}, err
	}
	return c.shown(p), nil
}

// confirmedPull reads the pull request again right before an action, and stops
// when it is no longer the one that the person confirmed.
func (c *client) confirmedPull(bindings []Binding, ref PullRef) (pullResponse, error) {
	if !validScope("github", ref.Scope) || !safeBranch(ref.Head) || !safeBranch(ref.Base) || !oid.MatchString(ref.HeadSHA) || ref.Number <= 0 {
		return pullResponse{}, invalid
	}
	if err := c.selectRepository(bindings, ref.Scope, ""); err != nil {
		return pullResponse{}, err
	}
	p, err := c.openedPull(ref)
	if err != nil {
		return p, err
	}
	if p.State != "open" || *p.Draft || p.Head.SHA != ref.HeadSHA || p.Base.Ref != ref.Base {
		return p, stale
	}
	return p, nil
}

// settledPull lets GitHub's own record decide what an action did, also when its
// answer never arrived.
func (c *client) settledPull(ref PullRef, done func(pullResponse) bool) (PullPreview, error) {
	p, err := c.openedPull(ref)
	if err != nil || p.Head.SHA != ref.HeadSHA || p.Base.Ref != ref.Base || !done(p) {
		return PullPreview{}, unknown
	}
	return c.shown(p), nil
}

func (c *client) mergePull(bindings []Binding, ref PullRef) (PullPreview, error) {
	ref.Scope = strings.ToLower(ref.Scope)
	if !slices.Contains([]string{"merge", "squash", "rebase"}, ref.Method) {
		return PullPreview{}, invalid
	}
	if _, err := c.confirmedPull(bindings, ref); err != nil {
		return PullPreview{}, err
	}
	// GitHub merges only while the head is still this commit.
	err := c.call("PUT", "/repos/"+c.scope+"/pulls/"+strconv.Itoa(ref.Number)+"/merge", map[string]any{"sha": ref.HeadSHA, "merge_method": ref.Method}, nil)
	if err != nil && err != unknown {
		return PullPreview{}, err
	}
	return c.settledPull(ref, func(p pullResponse) bool { return *p.Merged })
}

// GitHub converts a pull request to a draft through its GraphQL API alone.
const toDraft = "mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { clientMutationId } }"

func (c *client) draftPull(bindings []Binding, ref PullRef) (PullPreview, error) {
	ref.Scope = strings.ToLower(ref.Scope)
	p, err := c.confirmedPull(bindings, ref)
	if err != nil {
		return PullPreview{}, err
	}
	var answer struct{ Errors []json.RawMessage }
	err = c.call("POST", "/graphql", map[string]any{"query": toDraft, "variables": map[string]string{"id": p.NodeID}}, &answer)
	if err != nil && err != unknown {
		return PullPreview{}, err
	}
	result, e := c.settledPull(ref, func(p pullResponse) bool { return p.State == "open" && *p.Draft })
	if e != nil && err == nil && len(answer.Errors) > 0 {
		return PullPreview{}, refused
	}
	return result, e
}
