package trackers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

type pullFixture struct {
	t                                                  *testing.T
	bindings                                           []Binding
	target                                             PullTarget
	remoteBase, remoteHead                             string
	posted, requests                                   int
	existing, wrongMode, wrongRepo, moveAfter, timeout bool
}

func testPull(t *testing.T) *pullFixture {
	t.Helper()
	host := "example/app"
	target := PullTarget{Scope: host, Head: "work/issue", Base: "main", HeadSHA: strings.Repeat("a", 40), Title: "Improve lookup", Body: "Reviewed details", Draft: true}
	binding := Binding{Account: Account{ID: "verified", Host: "github.com", Provider: "github", Scopes: []string{host}}, Containers: map[string]string{host: "3"}, Principal: "5", Token: "dummy"}
	return &pullFixture{t: t, bindings: []Binding{binding}, target: target, remoteBase: strings.Repeat("b", 40), remoteHead: target.HeadSHA}
}

func (f *pullFixture) run(target PullTarget, create bool) (PullPreview, error) {
	f.t.Helper()
	c := client{ctx: f.t.Context(), transport: transport(f.serve)}
	return c.pull(f.bindings, target, create)
}

func (f *pullFixture) serve(r *http.Request) (*http.Response, error) {
	f.requests++
	if r.URL.Host != "api.github.com" || r.Header.Get("Authorization") != "Bearer dummy" {
		f.t.Fatal("unexpected host or actor")
	}
	repo := 3
	if f.wrongRepo {
		repo = 8
	}
	pull := fmt.Sprintf(`{"number":15,"state":"open","html_url":"https://invalid.example","title":"Improve lookup","body":"Reviewed details","draft":%t,"user":{"id":5},"head":{"ref":"work/issue","sha":"%s","repo":{"id":%d,"full_name":"example/app"}},"base":{"ref":"main","sha":"%s","repo":{"id":3,"full_name":"example/app"}}}`, !f.wrongMode, f.target.HeadSHA, repo, f.remoteBase)
	switch r.Method + " " + r.URL.Path {
	case "GET /user":
		return ok(`{"id":5,"login":"developer"}`)
	case "GET /repos/example/app":
		return ok(`{"id":3,"full_name":"example/app"}`)
	case "GET /repos/example/app/git/ref/heads/main":
		return ok(`{"ref":"refs/heads/main","object":{"type":"commit","sha":"` + f.remoteBase + `"}}`)
	case "GET /repos/example/app/git/ref/heads/work/issue":
		sha := f.remoteHead
		if f.posted > 0 && f.moveAfter {
			sha = strings.Repeat("c", 40)
		}
		return ok(`{"ref":"refs/heads/work/issue","object":{"type":"commit","sha":"` + sha + `"}}`)
	case "GET /repos/example/app/pulls":
		q := r.URL.Query()
		if q.Get("head") != "example:work/issue" || q.Get("state") != "open" || q.Get("base") != "main" {
			f.t.Fatal("unscoped lookup")
		}
		if f.existing || f.posted > 0 {
			return ok("[" + pull + "]")
		}
		return ok("[]")
	case "GET /repos/example/app/pulls/15":
		return ok(pull)
	case "POST /repos/example/app/pulls":
		f.posted++
		var payload map[string]any
		if json.NewDecoder(r.Body).Decode(&payload) != nil || len(payload) != 5 || payload["head"] != "work/issue" || payload["base"] != "main" ||
			payload["title"] != "Improve lookup" || payload["body"] != "Reviewed details" || payload["draft"] != true {
			f.t.Fatal("unexpected PR content")
		}
		if f.timeout {
			return nil, fmt.Errorf("simulated transport interruption")
		}
		return ok(pull)
	}
	f.t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
	return nil, nil
}

func TestPreviewCreateAndReuseSameRepositoryPull(t *testing.T) {
	f := testPull(t)
	preview, e := f.run(f.target, false)
	if e != nil || preview.BaseSHA != f.remoteBase || preview.Account != "developer" || preview.Number != 0 || preview.BindingID != "verified" || f.posted != 0 {
		t.Fatalf("preview failed %v %v", preview, e)
	}
	created, e := f.run(preview.PullTarget, true)
	if e != nil || created.Number != 15 || created.URL != "https://github.com/example/app/pull/15" || !created.Draft || f.posted != 1 {
		t.Fatalf("unexpected PR result %v %v", created, e)
	}
	for _, create := range []bool{false, true} {
		current, e := f.run(preview.PullTarget, create)
		if e != nil || current.Number != 15 || f.posted != 1 {
			t.Fatal("duplicate publication")
		}
	}
}

func TestPullRejectsUnknownBranchesAndStaleAuthority(t *testing.T) {
	f := testPull(t)
	if _, e := f.run(f.target, true); e != invalid {
		t.Fatal("created without binding")
	}
	for _, name := range []string{"../main", "main?x", "main#other", "x.lock", "refs/heads/main", "main", "HEAD", "work//issue", "-x", "a:b", "name%2f"} {
		p := f.target
		p.Head = name
		if _, e := f.run(p, false); e != invalid {
			t.Fatalf("accepted branch %q", name)
		}
	}
	if f.requests != 0 {
		t.Fatal("read network before validating target")
	}
	preview, e := f.run(f.target, false)
	if e != nil {
		t.Fatal(e)
	}
	wrong := preview.PullTarget
	wrong.BindingID = "somebody-else"
	if _, e = f.run(wrong, true); e != denied {
		t.Fatal("changed binding accepted")
	}
	f.remoteHead = strings.Repeat("c", 40)
	if _, e = f.run(preview.PullTarget, true); e != stale {
		t.Fatal("moved head accepted")
	}
	f.remoteHead = f.target.HeadSHA
	f.remoteBase = strings.Repeat("c", 40)
	if _, e = f.run(preview.PullTarget, true); e != stale {
		t.Fatal("moved base accepted")
	}
	f.bindings = nil
	if _, e = f.run(preview.PullTarget, true); e != denied || f.posted != 0 {
		t.Fatal("disconnected account accepted")
	}
}

func TestPullOutcomeReconciliation(t *testing.T) {
	for _, flag := range []string{"timeout", "mode", "move", "different repository"} {
		t.Run(flag, func(t *testing.T) {
			f := testPull(t)
			preview, e := f.run(f.target, false)
			if e != nil {
				t.Fatal(e)
			}
			switch flag {
			case "timeout":
				f.timeout = true
			case "mode":
				f.wrongMode = true
			case "move":
				f.moveAfter = true
			case "different repository":
				f.wrongRepo = true
			}
			if _, e = f.run(preview.PullTarget, true); e != unknown || f.posted != 1 {
				t.Fatalf("wrong failure or repeated POST %v", e)
			}
		})
	}
	f := testPull(t)
	f.existing = true
	f.wrongRepo = true
	if _, e := f.run(f.target, false); e != conflict || f.posted != 0 {
		t.Fatal("cross-repository PR accepted")
	}
}
