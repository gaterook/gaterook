package trackers

import (
	"net/http"
	"testing"
)

func TestImportChecksPrincipalAndScopeBeforeGrant(t *testing.T) {
	for _, scenario := range []string{"success", "principal", "redirect", "unavailable", "wrongScope", "invalidSelection"} {
		t.Run(scenario, func(t *testing.T) {
			b := Binding{Account: Account{ID: "target", Provider: "github", Host: "github.com"}, Imported: true, Principal: "42", Token: "fictional"}
			calls := 0
			c := client{ctx: t.Context(), transport: transport(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != "GET" || r.URL.Host != "api.github.com" || r.Header.Get("Authorization") != "Bearer fictional" {
					t.Fatal("wrong recipient")
				}
				if scenario == "unavailable" {
					return nil, denied
				}
				if r.URL.Path == "/user" {
					if scenario == "principal" {
						return ok(`{"id":41}`)
					}
					return ok(`{"id":42,"login":"development"}`)
				}
				if r.URL.Path != "/repos/sample/one" {
					t.Fatal("out of scope")
				}
				if scenario == "wrongScope" {
					return ok(`{"id":21,"full_name":"sample/two"}`)
				}
				return ok(`{"id":21,"full_name":"sample/one"}`)
			})}
			scope := "sample/one"
			if scenario == "redirect" {
				b.Host = "example.invalid"
			}
			if scenario == "invalidSelection" {
				scope += ",sample/one"
			}
			live, e := c.verifyImport(b, scope)
			if scenario == "success" {
				if e != nil || live.Principal != "42" || live.Containers[scope] != "21" || calls != 2 {
					t.Fatal("verified selection missing", e)
				}
			} else if e == nil || live.Token != "" || scenario == "principal" && calls != 1 || (scenario == "redirect" || scenario == "invalidSelection") && calls != 0 {
				t.Fatal("accepted wrong authority")
			}
		})
	}
}
func TestDisconnectDoesNotDeleteAnotherImportedAccount(t *testing.T) {
	b := []Binding{{Account: Account{ID: "first", Provider: "jira"}, Imported: true}, {Account: Account{ID: "second", Provider: "jira"}, Imported: true}, {Account: Account{ID: "active", Provider: "jira"}}}
	result, e := Execute(t.Context(), "integration.disconnect", []byte(`{"id":"first"}`), b)
	if e != nil || len(result.Bindings) != 2 || result.Bindings[0].ID != "second" || result.Bindings[1].ID != "active" {
		t.Fatal("unrelated account removed")
	}
}
