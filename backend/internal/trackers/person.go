package trackers

import "strings"

// Person is who works in this workspace, as a connected account names them.
type Person struct {
	Name      string `json:"name"`
	Workspace string `json:"workspace"`
	Account   string `json:"account"`
}

// Owner reads the person from an account that they have confirmed. Jira comes first because it knows a full name and
// belongs to an organization. Owner returns nil when no account can name the person.
func Owner(bindings []Binding) *Person {
	var found *Person
	for _, b := range bindings {
		if b.Pending || b.Imported || b.Principal == "" || !b.safeLabel(b.Account.Account) {
			continue
		}
		if b.Provider == "jira" {
			account := b.Host
			// The site knows the address better than the person who typed one beside a token.
			for _, address := range []string{b.Email, b.Address} {
				if b.safeAddress(address) {
					account = address
				}
			}
			return &Person{b.Account.Account, strings.TrimSuffix(b.Host, ".atlassian.net"), account}
		}
		if found == nil && b.Provider == "github" {
			found = &Person{"@" + b.Account.Account, commonOwner(b.Scopes), b.Host + "/" + b.Account.Account}
		}
	}
	return found
}

// commonOwner names the account or organization that has all selected repositories.
func commonOwner(repositories []string) string {
	owner := ""
	for _, repository := range repositories {
		name, _, _ := strings.Cut(repository, "/")
		if owner != "" && owner != name {
			return "GitHub"
		}
		owner = name
	}
	if owner == "" {
		return "GitHub"
	}
	return owner
}

// safeAddress accepts an e-mail address that can be shown to the person.
func (b Binding) safeAddress(address string) bool {
	name, host, _ := strings.Cut(address, "@")
	return visible(address, 254) && name != "" && host != "" && !strings.Contains(host, "@") && b.safeLabel(address)
}
