package agents

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The report before the account used anything, and one afterwards: the CLI adds a table and descriptions.
const agyUsage = `{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Example","description":"Quota","buckets":[]}]}},"duration_seconds":0.5,"response":"","conversation_id":"","num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}`

const agyUsed = `{"status":"SUCCESS","command":{"name":"usage","data":{"description":"Models share a weekly limit.","groups":[{"name":"First","description":"Models in this group: One, Two","buckets":[{"id":"first-weekly","name":"Weekly Limit Remaining","remaining_fraction":0.75,"reset_time":"2026-12-28T00:00:00Z","window":"weekly"}]},{"name":"Second","description":"","buckets":[]}]}},"duration_seconds":0.5,"response":"First\tWeekly Limit Remaining\t75%\t2026-12-28T00:00:00Z\n","conversation_id":"","num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}`

func TestAgyIdentityRequiresCompleteUsage(t *testing.T) {
	root, source, _ := localAuthFixture(t, "antigravity")
	dir := CLIProfile(filepath.Join(root, "antigravity"))
	if err := os.WriteFile(source, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	login, err := readAgyLogin(dir)
	if err != nil {
		t.Fatal(err)
	}
	withIdentity := func(fields string) string { return "{" + fields + "," + agyUsage[1:] }
	valid := withIdentity(`"email":"dev@example.com","user":{"email":"dev@example.com"},"account":"dev@example.com"`)
	if id, err := agyIdentity(dir, login, []byte(valid)); err != nil || id != "dev@example.com" {
		t.Fatal("consistent provider email was lost")
	}
	// What the account used and how the CLI words it never change who is signed in.
	before, err := agyIdentity(dir, login, []byte(agyUsage))
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{
		agyUsed, strings.Replace(agyUsed, `"response":"First`, `"response":"Please sign in to another plan. First`, 1),
		strings.Replace(agyUsed, `"response"`, `"later_field":{"list":[1]},"response"`, 1),
	} {
		if id, err := agyIdentity(dir, login, []byte(raw)); err != nil || id != before {
			t.Fatal("a report about used limits ended the sign-in", err)
		}
	}
	if id, err := agyIdentity(dir, login, []byte(withIdentity(`"account":{"email":"dev@example.com","plan":"Example"}`))); err != nil || id != "dev@example.com" {
		t.Fatal("the plan of an account hid its email")
	}
	for _, raw := range []string{
		`{}`, `{"status":"SUCCESS"}`, agyUsage + agyUsage,
		strings.Replace(agyUsage, "SUCCESS", "FAILED", 1),
		strings.Replace(agyUsage, `"name":"usage"`, `"name":"login"`, 1),
		strings.Replace(agyUsage, `"input_tokens":0`, `"input_tokens":null`, 1),
		strings.Replace(agyUsage, `"buckets":[]`, `"buckets":null`, 1),
		strings.Replace(agyUsage, `"Example"`, `" "`, 1),
		strings.Replace(agyUsage, `"conversation_id":""`, `"conversation_id":"started"`, 1),
		strings.Replace(agyUsed, `"remaining_fraction"`, `"id":"second","remaining_fraction"`, 1),
		withIdentity(`"email":"one@example.com","account":{"email":"two@example.com"}`),
		withIdentity(`"email":"one@example.com","Email":"two@example.com"`),
		withIdentity(`"account":null`), withIdentity(`"user":{}`), withIdentity(`"email":""`),
		withIdentity(`"account":{"email":"malformed"}`), withIdentity(`"error":"failure"`),
	} {
		if id, err := agyIdentity(dir, login, []byte(raw)); id != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted incomplete, malformed or contradictory usage")
		}
	}
}

// agySignIn is a sign-in file as the CLI writes it. Each renewal brings another token.
func agySignIn(token, address string) []byte {
	return []byte(`{"token":{"access_token":"` + token + `","refresh_token":"synthetic","expiry":"2026-12-24T22:00:00Z"},"auth_method":"consumer","id_token_email":"` + address + `"}`)
}

// The two places of a sign-in file: that of the CLI, and that of a workspace profile.
func eachAgyProfile(t *testing.T, test func(t *testing.T, dir, source string)) {
	for _, local := range []bool{true, false} {
		root, source, _ := localAuthFixture(t, "antigravity")
		dir := CLIProfile(filepath.Join(root, "antigravity"))
		if !local {
			dir = root
			source = filepath.Join(dir, antigravityAuth)
			if err := os.MkdirAll(filepath.Dir(source), 0700); err != nil {
				t.Fatal(err)
			}
		}
		test(t, dir, source)
	}
}

func TestAgyAccountOutlivesItsToken(t *testing.T) {
	eachAgyProfile(t, func(t *testing.T, dir, source string) {
		write := func(token, address string) {
			t.Helper()
			// The CLI replaces the file as a whole.
			if err := os.WriteFile(source+".new", agySignIn(token, address), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(source+".new", source); err != nil {
				t.Fatal(err)
			}
		}
		read := func() agyLogin {
			t.Helper()
			login, err := readAgyLogin(dir)
			if err != nil {
				t.Fatal(err)
			}
			return login
		}
		write("first", "Dev@example.com")
		first, now := read(), time.Now()
		p := providers["antigravity"]
		state := p.loginState(dir, now)
		if id, err := agyIdentity(dir, first, []byte(agyUsage)); err != nil || id != "dev@example.com" {
			t.Fatal("the account has no name", id, err)
		}

		// A token that is renewed while GateRook asks, or later, belongs to the same account.
		write("second", "dev@example.com")
		if id, err := agyIdentity(dir, first, []byte(agyUsage)); err != nil || id != "dev@example.com" {
			t.Fatal("a renewed token ended the sign-in", id, err)
		}
		if state == "" || p.loginState(dir, now) != state {
			t.Fatal("a renewed token looks like another login")
		}

		// The CLI and its file have to agree on who that is.
		named := func(address string) []byte { return []byte(`{"email":"` + address + `",` + agyUsage[1:]) }
		if id, err := agyIdentity(dir, first, named("dev@example.com")); err != nil || id != "dev@example.com" {
			t.Fatal("the named account was lost", id, err)
		}
		if id, err := agyIdentity(dir, first, named("other@example.com")); id != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted a report about another account")
		}

		// Another account is another one, also when it signs in during the question.
		write("third", "other@example.com")
		if id, err := agyIdentity(dir, first, []byte(agyUsage)); id != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted another account during the probe")
		}
		if p.loginState(dir, now) == state {
			t.Fatal("another account kept the login")
		}
		if id, err := agyIdentity(dir, read(), []byte(agyUsage)); err != nil || id != "other@example.com" {
			t.Fatal("the next account was lost", id, err)
		}
		if id, err := agyIdentity(dir, read(), []byte(strings.Replace(agyUsage, "SUCCESS", "FAILED", 1))); id != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("the file alone established an account")
		}
	})
}

// Without an address the exact state of the file stands for the account.
func TestAgyIdentityBindsGeneration(t *testing.T) {
	eachAgyProfile(t, func(t *testing.T, dir, source string) {
		prefix := "Profile-"
		if usesCLIAccount(dir) {
			prefix = "CLI-"
		}
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		must(os.WriteFile(source, agySignIn("synthetic", "not an address"), 0600))
		login, err := readAgyLogin(dir)
		must(err)
		id, err := agyIdentity(dir, login, []byte(agyUsage))
		must(err)
		name, key, ok := strings.Cut(id, "\x00")
		if !ok || !strings.HasPrefix(name, prefix) || len(name) != len(prefix)+12 || key != login.generation || len(key) != 64 {
			t.Fatal("expected a short profile label and a separate complete binding")
		}
		must(os.WriteFile(source+".new", agySignIn("synthetic", "not an address"), 0600))
		must(os.Rename(source+".new", source))
		if stale, err := agyIdentity(dir, login, []byte(agyUsage)); stale != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted credentials replaced during the probe")
		}
		next, err := readAgyLogin(dir)
		must(err)
		changed, err := agyIdentity(dir, next, []byte(agyUsage))
		must(err)
		if changed == id {
			t.Fatal("rotation did not invalidate the account binding")
		}
		must(os.Chmod(source, 0644))
		if _, err := readAgyLogin(dir); !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted a shared token")
		}
		must(os.Remove(source))
		if stale, err := agyIdentity(dir, next, []byte(agyUsage)); stale != "" || !errors.Is(err, identityUnavailable) {
			t.Fatal("accepted usage after sign-out")
		}
	})
}
