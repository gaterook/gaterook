package memory

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestAnEntryIsPlainAndHasItsLimits(t *testing.T) {
	e, err := Clean("  Dev uses\nthe\u202e sandbox ", "One\r\nline\u200b and\ttabs\x00\n\n", []string{" Bank ", "bank", "", strings.Repeat("x", maxWord+1), "test money"})
	if err != nil || e.Title != "Dev uses the sandbox" || e.Text != "One\nline and\ttabs" || !slices.Equal(e.Words, []string{"Bank", "test money"}) {
		t.Fatalf("%+v %v", e, err)
	}
	for _, title := range []string{"", " \n\u200b", strings.Repeat("ж", MaxTitle+1)} {
		if _, err := Clean(title, "", nil); err != Untitled {
			t.Errorf("%q: %v", title, err)
		}
	}
	if _, err := Clean(strings.Repeat("ж", MaxTitle), strings.Repeat("ж", MaxText), nil); err != nil {
		t.Error(err)
	}
	if _, err := Clean("Long", strings.Repeat("ж", MaxText+1), nil); err != TooLong {
		t.Error(err)
	}
}

func TestSecretsStayOut(t *testing.T) {
	for _, text := range []string{
		"-----BEGIN OPENSSH PRIVATE KEY-----\nabc", "Use ghp_abcdefghijklmnop123456", "AKIAABCDEFGHIJKLMNOP", "sk-proj-abcdefghijklmnop",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef", "password: hunter2", "Password = `s3cret`", "the token is a1b2c3d4", "пароль: qwerty123", "Токен это abc123",
		"postgres://app:letmein@db.example/orders", "API_KEY=9f8e7d6c",
	} {
		for _, at := range [][2]string{{"Sign in", text}, {text[:min(len(text), 60)], ""}} {
			if _, err := Clean(at[0], at[1], nil); err != Sensitive && at[1] != "" {
				t.Errorf("kept %q: %v", text, err)
			}
		}
		if _, err := Clean("Sign in", "", []string{text[:min(len(text), 40)]}); strings.HasPrefix(text, "AKIA") && err != Sensitive {
			t.Errorf("kept the word %q", text)
		}
	}
	for _, text := range []string{
		"The password is in the vault of the team.", "The token is kept by the service payments-dev.", "Reset the password on port 8099.", "Пароль лежит в связке ключей.",
		"Tokens expire after 184 days.", "secret: see the vault", "https://dev.acme.example/refunds?id=2048", "The API key: ask the team", "Use sk-learn 1.5 for it",
	} {
		if _, err := Clean("Sign in", text, nil); err != nil {
			t.Errorf("refused %q", text)
		}
	}
}

func TestOnlyTheDeveloperChangesTheirEntries(t *testing.T) {
	b := &Book{}
	save := func(id string, revision int64, by, title string) (Entry, error) {
		t.Helper()
		e, err := Clean(title, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		e.By, e.Run, e.Source = by, "run-"+by, "PAY-1"
		return b.Save(id, revision, e)
	}
	mine, _ := save("", 0, Developer, "Support reads the admin")
	theirs, err := save("", 0, "codex", "Dev uses the sandbox")
	if err != nil || theirs.ID == mine.ID || len(theirs.ID) != 6 || b.Entries[0].ID != theirs.ID {
		t.Fatal(b.Entries, err)
	}
	if _, err := save(mine.ID, 0, "codex", "Support reads the log"); err != Theirs {
		t.Error("an agent changed the entry of the developer", err)
	}
	if _, _, err := b.Delete(mine.ID, "codex"); err != Theirs {
		t.Error("an agent deleted the entry of the developer", err)
	}
	changed, err := save(theirs.ID, theirs.Revision, "claude-desktop", "Dev uses the sandbox of the provider")
	if err != nil || changed.ID != theirs.ID || changed.Revision != 2 || changed.Run != "run-codex" || changed.By != "claude-desktop" || len(b.Entries) != 2 {
		t.Fatal(changed, err)
	}
	if _, err := save(theirs.ID, theirs.Revision, Developer, "An older view"); err != Changed {
		t.Error("overwrote an entry unseen", err)
	}
	// From now on it is that of the developer.
	if _, err := save(theirs.ID, 2, Developer, "Dev uses the sandbox"); err != nil {
		t.Fatal(err)
	}
	if _, err := save(theirs.ID, 0, "codex", "Dev uses the bank"); err != Theirs {
		t.Error(err)
	}
	if _, err := save("nobody", 0, Developer, "Nothing"); err != Gone {
		t.Error(err)
	}
	if e, at, err := b.Delete(mine.ID, Developer); err != nil || e.ID != mine.ID || at != 1 || len(b.Entries) != 1 || b.Find(mine.ID) != nil {
		t.Error(e, at, err)
	}
}

func TestOneFactStandsOnce(t *testing.T) {
	b := &Book{}
	add := func(title, text string) error {
		e, err := Clean(title, text, nil)
		if err != nil {
			t.Fatal(err)
		}
		_, err = b.Save("", 0, e)
		return err
	}
	if err := add("The webhook tests have a task of their own", "Run webhookTest. The normal test task leaves them out."); err != nil {
		t.Fatal(err)
	}
	for _, again := range [][2]string{
		{"the webhook test has a task of its own", ""},
		{"Webhook tests have their own task", "Run webhookTest, because the normal test task leaves them out."},
	} {
		var same Same
		if err := add(again[0], again[1]); !errors.As(err, &same) || same.Entry.ID != b.Entries[0].ID {
			t.Errorf("%q: %v", again, err)
		}
	}
	if err := add("The webhook tests need Docker", "They start a stand-in for the provider."); err != nil || len(b.Entries) != 2 {
		t.Error(err)
	}
}
