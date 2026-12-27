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
	"time"
	"unicode/utf8"

	"github.com/gaterook/gaterook/backend/internal/git"
	"github.com/gaterook/gaterook/backend/internal/github"
)

// PullTarget describes a publication inside one repository. The workspace
// derives the repository and the branch from the reviewed checkout.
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
	// Number names the open pull request that the branch already has. A target that
	// comes with one is about this pull request alone, and about its base on GitHub.
	Number int `json:"number"`
	// Push says that GitHub does not have the reviewed commit on this branch yet.
	// A confirmed publication sends it first.
	Push bool `json:"push,omitempty"`
	// Before lists commits from before the reviewed ones, the likeliest that
	// GitHub knows first. They stand in for a reviewed commit that is only here.
	Before []string `json:"-"`
}

type PullPreview struct {
	PullTarget
	Account string `json:"account"`
	URL     string `json:"url"`
	// State is "open", "merged" or "closed" for a pull request that exists.
	State string `json:"state,omitempty"`
	// Method is how this repository merges: "merge", "squash" or "rebase".
	Method string `json:"method,omitempty"`
	// Shared is the newest commit that the branch has in common with its base. It
	// is empty when GitHub has none of the commits that could tell.
	Shared string `json:"-"`
	// Earlier counts the commits before the reviewed ones that its base does not have.
	Earlier int `json:"earlier,omitempty"`
	// Pushable says that the account comes from the GitHub CLI, which signs Git in.
	// With an account of the settings the person pushes the branch.
	Pushable bool `json:"pushable,omitempty"`
	// Ahead says that GitHub has commits that the run does not have. The workspace
	// compares them with the checkout when it reads an open pull request.
	Ahead bool `json:"ahead,omitempty"`
	// Landed is the newest commit of the run that a merged pull request brought to
	// its base.
	Landed string `json:"landed,omitempty"`
	// Waits lists what GitHub still wants before it takes a merge. Running and
	// Failed count the checks of the commit, only the required ones where they are
	// what GitHub waits for.
	Waits   []string `json:"waits,omitempty"`
	Running int      `json:"running,omitempty"`
	Failed  int      `json:"failed,omitempty"`
}

// Source is the checkout that has the reviewed commit.
type Source interface {
	// Holds tells whether the reviewed commit continues another one.
	Holds(ctx context.Context, commit string) bool
	// Push sends the reviewed commit to its branch, with the sign-in that a copy of
	// the GitHub CLI has for this account.
	Push(ctx context.Context, cli *github.CLI, account string) error
}

// PullRef names a pull request that the workspace opened. The number comes from
// its own record, the repository and the branch from the reviewed checkout. An
// action also carries what the person confirmed: the commit, the branch that
// receives it and the method. A read carries the newest commit of the run and its
// checkout, to find out whether a merge has it.
type PullRef struct {
	Scope, Head, HeadSHA, Base, Method string
	Number                             int
	From                               Source
}

func (r PullRef) path() string { return "/repos/" + r.Scope + "/pulls/" + strconv.Itoa(r.Number) }

// PreviewPull resolves the current GitHub account and the base SHA if omitted.
// Number and URL identify an existing open PR for this exact pair of refs. It
// also says whether the reviewed commit has to be pushed.
func PreviewPull(ctx context.Context, bindings []Binding, target PullTarget, from Source) (PullPreview, error) {
	return publisher(ctx).pull(bindings, target, from, false)
}

// CreatePull is called only after desktop confirmation. It requires the binding
// and both commit IDs from the preview, and pushes only when the preview said so.
// Never replay an uncertain POST.
func CreatePull(ctx context.Context, bindings []Binding, target PullTarget, from Source) (PullPreview, error) {
	return publisher(ctx).pull(bindings, target, from, true)
}

// ReadPull returns what GitHub has now.
func ReadPull(ctx context.Context, bindings []Binding, ref PullRef) (PullPreview, error) {
	return publisher(ctx).readPull(bindings, ref)
}

// MergePull and DraftPull are called only after desktop confirmation. They act
// on the confirmed commit alone. Never replay an uncertain answer.
func MergePull(ctx context.Context, bindings []Binding, ref PullRef) (PullPreview, error) {
	return publisher(ctx).mergePull(bindings, ref)
}

func DraftPull(ctx context.Context, bindings []Binding, ref PullRef) (PullPreview, error) {
	return publisher(ctx).draftPull(bindings, ref)
}

var (
	branchName = regexp.MustCompile("^[A-Za-z0-9_][A-Za-z0-9._/-]{0,254}$")
	oid        = regexp.MustCompile("^[0-9a-f]{40}$")
	conflict   = errors.New("CONFLICT")
	noBase     = errors.New("BASE_MISSING")
	// The branch arrived, but its pull request is not open.
	unopened = errors.New("PULL_MISSING")
	// How long GitHub can need until it opens a pull request for a new branch.
	settling = []time.Duration{time.Second, 2 * time.Second}
)

// ValidPullBranch reports whether a branch can be used in GitHub pull requests.
func ValidPullBranch(name string) bool {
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
	MergeableState     string `json:"mergeable_state"`
	Draft, Merged      *bool
	User               person
	Head, Base         pullSide
}

// matches tells whether an open pull request belongs to these branches. The commit
// of its base does not count: GitHub can name an older one after the base has moved.
func (c *client) matches(p pullResponse, t PullTarget) bool {
	return p.Number > 0 && p.State == "open" && p.Draft != nil &&
		p.Head.Ref == t.Head && p.Head.SHA == t.HeadSHA && p.Base.Ref == t.Base &&
		p.Head.Repo.ID.String() == c.container && p.Base.Repo.ID.String() == c.container &&
		strings.EqualFold(p.Head.Repo.FullName, c.scope) && strings.EqualFold(p.Base.Repo.FullName, c.scope)
}

func refPath(scope, name string) string { return "/repos/" + scope + "/git/ref/heads/" + name }

// remoteRef returns the commit of a branch on GitHub, and nothing when there is no
// such branch. The account sees the repository, so what it cannot find is not
// there. An empty repository answers with a conflict.
func (c *client) remoteRef(name string) (string, error) {
	var ref struct {
		Ref    string
		Object struct{ Type, SHA string }
	}
	err := c.call("GET", refPath(c.scope, name), nil, &ref)
	if err == denied || err == stale {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if ref.Ref != "refs/heads/"+name || ref.Object.Type != "commit" || !oid.MatchString(ref.Object.SHA) {
		return "", unavailable
	}
	return ref.Object.SHA, nil
}

// refs returns the commit that GitHub has on the branch. The base has to be there
// too, and still be the one that the person has seen.
func (c *client) refs(t *PullTarget) (string, error) {
	base, err := c.remoteRef(t.Base)
	switch {
	case err != nil:
		return "", err
	case base == "":
		return "", noBase
	case t.BaseSHA != "" && t.BaseSHA != base:
		return "", stale
	case base == t.HeadSHA:
		return "", conflict
	}
	t.BaseSHA = base
	return c.remoteRef(t.Head)
}

// shared returns the newest commit that the base has in common with the first of
// these commits that GitHub knows.
func (c *client) shared(base string, commits ...string) (string, error) {
	err := denied
	for _, commit := range commits {
		var v struct {
			MergeBase struct{ SHA string } `json:"merge_base_commit"`
		}
		// Only the first page lists the files, and it can be large.
		if err = c.call("GET", "/repos/"+c.scope+"/compare/"+base+"..."+commit+"?per_page=1&page=2", nil, &v); err == denied {
			continue
		}
		if err == nil && !oid.MatchString(v.MergeBase.SHA) {
			err = unavailable
		}
		return v.MergeBase.SHA, err
	}
	return "", err
}

// branchPull returns the open pull request of the branch, and an empty one when it
// has none. A target with a number gets that pull request or an error.
func (c *client) branchPull(t PullTarget, path string) (p pullResponse, err error) {
	if t.Number > 0 {
		if p, err = c.openedPull(PullRef{Scope: t.Scope, Head: t.Head, Number: t.Number}); err == nil && p.State != "open" {
			err = conflict
		}
		return p, err
	}
	var list []pullResponse
	if err = c.call("GET", path, nil, &list); err != nil {
		return p, err
	}
	if list == nil || len(list) > 1 {
		return p, conflict
	}
	if len(list) == 1 {
		p = list[0]
	}
	return p, nil
}

// send pushes the reviewed commit. Where Git got no answer, GitHub's own record
// says whether the commit arrived.
func (c *client) send(t PullTarget, from Source, cli *github.CLI) error {
	err := from.Push(c.ctx, cli, c.Account.Account)
	if err != git.Unsent {
		return err
	}
	switch head, e := c.remoteRef(t.Head); {
	case e != nil:
		return unknown
	case head == t.HeadSHA:
		return nil
	}
	return err
}

func (c *client) pull(bindings []Binding, t PullTarget, from Source, create bool) (PullPreview, error) {
	// A pull request that is open already keeps the text that it has on GitHub.
	worded := t.Number > 0 || (!create || strings.TrimSpace(t.Title) != "") &&
		utf8.RuneCountInString(t.Title) <= 256 && !strings.ContainsAny(t.Title, "\r\n\x00") &&
		utf8.RuneCountInString(t.Body) <= 32000 && !strings.ContainsRune(t.Body, 0)
	if !worded || !validScope("github", t.Scope) || !ValidPullBranch(t.Head) || !ValidPullBranch(t.Base) || t.Head == t.Base ||
		!oid.MatchString(t.HeadSHA) || (create || t.BaseSHA != "") && !oid.MatchString(t.BaseSHA) ||
		slices.ContainsFunc(t.Before, func(sha string) bool { return !oid.MatchString(sha) }) ||
		create && t.BindingID == "" {
		return PullPreview{}, invalid
	}
	t.Scope = strings.ToLower(t.Scope)
	path := "/repos/" + t.Scope + "/pulls"
	owner, _, _ := strings.Cut(t.Scope, "/")
	params := url.Values{"state": {"open"}, "head": {owner + ":" + t.Head}, "base": {t.Base}, "per_page": {"2"}}
	opened, refs := path+"?"+params.Encode(), []string{refPath(t.Scope, t.Base), refPath(t.Scope, t.Head)}
	if t.Number > 0 {
		opened = path + "/" + strconv.Itoa(t.Number)
	}
	if err := c.selectRepository(bindings, t.Scope, t.BindingID, append(refs, opened)...); err != nil {
		return PullPreview{}, err
	}
	t.BindingID = c.ID
	p, err := c.branchPull(t, opened)
	if err != nil {
		return PullPreview{}, err
	}
	if t.Number > 0 && !create {
		// Its base can have changed on GitHub since the run opened it.
		t.Base = p.Base.Ref
	}
	head, err := c.refs(&t)
	if err != nil {
		return PullPreview{}, err
	}
	if p.Number > 0 {
		// Until a push the pull request still has the older commit.
		was := t
		was.HeadSHA = head
		if !c.matches(p, was) {
			return PullPreview{}, conflict
		}
	}
	push, planned := head != t.HeadSHA, t
	t.Number, t.Push = p.Number, false
	// Only the GitHub CLI can sign Git in. With an account of the settings the
	// person pushes the branch.
	cli, _ := c.transport.(*github.CLI)
	result := PullPreview{PullTarget: t, Account: c.Account.Account, Pushable: cli != nil}
	show := func(p pullResponse) PullPreview {
		result.Title, result.Body, result.Draft = p.Title, p.Body, *p.Draft
		result.Number, result.URL, result.State = p.Number, c.pullURL(p.Number), "open"
		return result
	}
	if push {
		switch {
		case head != "" && !from.Holds(c.ctx, head):
			return PullPreview{}, git.Diverged
		case cli == nil || create && (!planned.Push || planned.Number != p.Number):
			return PullPreview{}, stale
		case !c.pushes:
			return PullPreview{}, denied
		}
		if create {
			if err := c.send(t, from, cli); err != nil {
				return PullPreview{}, err
			}
			if p.Number > 0 {
				return show(p), nil
			}
			// The base can move while Git sends a large branch.
			c.ahead(refs...)
			if now, err := c.refs(&t); err != nil || now != t.HeadSHA {
				return PullPreview{}, unopened
			}
		}
	}
	if !create && (push || p.Number == 0) {
		known := []string{t.HeadSHA}
		if push {
			known = t.Before
		}
		result.Push = push
		if result.Shared, err = c.shared(t.BaseSHA, known...); push && err == denied {
			err = nil
		}
		if err != nil {
			return PullPreview{}, err
		}
		if p.Number > 0 {
			show(p)
		}
		return result, nil
	}
	if planned.Number > 0 {
		// GitHub got the commit in another way, so nothing is left to send.
		return show(p), nil
	}
	posted := p.Number == 0
	if posted {
		payload := map[string]any{"head": t.Head, "base": t.Base, "title": t.Title, "body": t.Body, "draft": t.Draft}
		err := c.call("POST", path, payload, &p)
		if push {
			// GitHub may not know a branch yet that has just arrived. It says so
			// clearly, so the same request can go again.
			for i := 0; i < len(settling) && err == invalid; i++ {
				time.Sleep(settling[i])
				err = c.call("POST", path, payload, &p)
			}
			if err != nil && err != unknown {
				err = unopened
			}
		}
		if err != nil {
			return PullPreview{}, err
		}
		if !c.matches(p, t) || p.Base.SHA != t.BaseSHA {
			return PullPreview{}, unknown
		}
		c.ahead(append(refs, path+"/"+strconv.Itoa(p.Number))...)
	}
	var current pullResponse
	err = c.call("GET", path+"/"+strconv.Itoa(p.Number), nil, &current)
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
		now, err := c.refs(&t)
		if err != nil || now != t.HeadSHA || current.User.identity() != c.Principal || *current.Draft != t.Draft ||
			current.Title != t.Title || current.Body != t.Body {
			return PullPreview{}, unknown
		}
	} else if create && (*current.Draft != t.Draft || current.Title != t.Title || current.Body != t.Body) {
		return PullPreview{}, conflict
	}
	return show(current), nil
}

// Never pass through an arbitrary URL from a provider response.
func (c *client) pullURL(number int) string {
	return "https://github.com/" + c.scope + "/pull/" + strconv.Itoa(number)
}

// openedPull reads one pull request of this repository by its number. A number
// that belongs to other work, or to a fork, is refused.
func (c *client) openedPull(ref PullRef) (pullResponse, error) {
	var p pullResponse
	if err := c.call("GET", ref.path(), nil, &p); err != nil {
		return p, err
	}
	if p.Number != ref.Number || p.NodeID == "" || p.Draft == nil || p.Merged == nil || p.State != "closed" && (p.State != "open" || *p.Merged) ||
		p.Head.Ref != ref.Head || !oid.MatchString(p.Head.SHA) || !ValidPullBranch(p.Base.Ref) ||
		p.Head.Repo.ID.String() != c.container || p.Base.Repo.ID.String() != c.container ||
		!strings.EqualFold(p.Head.Repo.FullName, c.scope) || !strings.EqualFold(p.Base.Repo.FullName, c.scope) {
		return p, conflict
	}
	return p, nil
}

func (c *client) shown(p pullResponse) PullPreview {
	state, landed := p.State, ""
	if *p.Merged {
		state, landed = "merged", p.Head.SHA
	}
	_, cli := c.transport.(*github.CLI)
	return PullPreview{
		PullTarget: PullTarget{BindingID: c.ID, Scope: c.scope, Head: p.Head.Ref, HeadSHA: p.Head.SHA, Base: p.Base.Ref, BaseSHA: p.Base.SHA, Title: p.Title, Body: p.Body, Draft: *p.Draft, Number: p.Number},
		Account:    c.Account.Account, URL: c.pullURL(p.Number), State: state, Method: c.mergeMethod, Pushable: cli, Landed: landed,
	}
}

func (c *client) readPull(bindings []Binding, ref PullRef) (PullPreview, error) {
	ref.Scope = strings.ToLower(ref.Scope)
	if !validScope("github", ref.Scope) || !ValidPullBranch(ref.Head) || ref.Number <= 0 {
		return PullPreview{}, invalid
	}
	if err := c.selectRepository(bindings, ref.Scope, "", ref.path()); err != nil {
		return PullPreview{}, err
	}
	p, err := c.openedPull(ref)
	if err != nil {
		return PullPreview{}, err
	}
	v := c.shown(p)
	c.waits(p, &v)
	// Somebody can have updated the branch on GitHub before the merge. Then it has
	// more commits than the run, and those of the run among them.
	if v.Landed != "" && ref.From != nil && oid.MatchString(ref.HeadSHA) && ref.HeadSHA != v.Landed && !ref.From.Holds(c.ctx, v.Landed) {
		if base, err := c.shared(v.Landed, ref.HeadSHA); err == nil && base == ref.HeadSHA {
			v.Landed = base
		}
	}
	return v, nil
}

// confirmedPull reads the pull request again right before an action, and stops
// when it is no longer the one that the person confirmed.
func (c *client) confirmedPull(bindings []Binding, ref PullRef) (pullResponse, error) {
	if !validScope("github", ref.Scope) || !ValidPullBranch(ref.Head) || !ValidPullBranch(ref.Base) || !oid.MatchString(ref.HeadSHA) || ref.Number <= 0 {
		return pullResponse{}, invalid
	}
	if err := c.selectRepository(bindings, ref.Scope, "", ref.path()); err != nil {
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
	err := c.call("PUT", ref.path()+"/merge", map[string]any{"sha": ref.HeadSHA, "merge_method": ref.Method}, nil)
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
