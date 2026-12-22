package trackers

import "testing"

func TestOwnerNamesThePersonFromAConfirmedAccount(t *testing.T) {
	jira := Binding{Account: Account{ID: "j", Provider: "jira", Method: "signin", Host: "acme.atlassian.net", Account: "Alex Morgan",
		Scopes: []string{"PAY"}}, Principal: "owner:42", Token: "fictional-token"}
	github := Binding{Account: Account{ID: "g", Provider: "github", Method: "token", Host: "github.com", Account: "alex",
		Scopes: []string{"acme/api", "acme/web"}}, Principal: "42", Token: "fictional-token"}
	change := func(b Binding, f func(*Binding)) Binding { f(&b); return b }
	for name, c := range map[string]struct {
		bindings []Binding
		want     *Person
	}{
		"nothing is connected": {},
		"a review is still open": {bindings: []Binding{change(jira, func(b *Binding) { b.Pending = true }),
			change(github, func(b *Binding) { b.Pending = true })}},
		"an old account was not checked": {bindings: []Binding{change(jira, func(b *Binding) { b.Imported = true }),
			change(github, func(b *Binding) { b.Principal = "" })}},
		"Jira without an address": {bindings: []Binding{jira}, want: &Person{"Alex Morgan", "acme", "acme.atlassian.net"}},
		"Jira names a person before GitHub": {bindings: []Binding{github, change(jira, func(b *Binding) { b.Address = "alex@acme.example" })},
			want: &Person{"Alex Morgan", "acme", "alex@acme.example"}},
		"the address beside a token": {bindings: []Binding{change(jira, func(b *Binding) { b.Method, b.Email = "token", "typed@acme.example" })},
			want: &Person{"Alex Morgan", "acme", "typed@acme.example"}},
		"the site corrects a typed address": {bindings: []Binding{change(jira, func(b *Binding) {
			b.Method, b.Email, b.Address = "token", "typed@acme.example", "alex@acme.example"
		})}, want: &Person{"Alex Morgan", "acme", "alex@acme.example"}},
		"an address that hides something": {bindings: []Binding{change(jira, func(b *Binding) { b.Address = "alex@acme.example\u202e" })},
			want: &Person{"Alex Morgan", "acme", "acme.atlassian.net"}},
		"an address that holds the token": {bindings: []Binding{change(jira, func(b *Binding) { b.Address = "fictional-token@acme.example" })},
			want: &Person{"Alex Morgan", "acme", "acme.atlassian.net"}},
		"no address at all": {bindings: []Binding{change(jira, func(b *Binding) { b.Address = "alex" })},
			want: &Person{"Alex Morgan", "acme", "acme.atlassian.net"}},
		"a name that holds the token": {bindings: []Binding{change(jira, func(b *Binding) { b.Account.Account = "fictional-token" }), github},
			want: &Person{"@alex", "acme", "github.com/alex"}},
		"repositories of several owners": {bindings: []Binding{change(github, func(b *Binding) { b.Scopes = []string{"acme/api", "alex/notes"} })},
			want: &Person{"@alex", "GitHub", "github.com/alex"}},
	} {
		t.Run(name, func(t *testing.T) {
			got := Owner(c.bindings)
			if got == nil || c.want == nil {
				if got != nil || c.want != nil {
					t.Fatalf("got %v, want %v", got, c.want)
				}
			} else if *got != *c.want {
				t.Fatalf("got %v, want %v", *got, *c.want)
			}
		})
	}
}
