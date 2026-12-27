package agents

import (
	"context"
	"os"
	"strings"
	"unicode/utf8"
)

// Instructions is a snapshot of the shared guide at the root of one checkout.
// Prefer the cross-agent file. Keep using an existing Claude guide if it is the only one.
type Instructions struct {
	Name, Text, Revision string
	mode                 os.FileMode
}

func ReadInstructions(dir *os.Root) (Instructions, error) {
	for _, name := range []string{"AGENTS.md", "CLAUDE.md"} {
		text, revision, mode, err := readText(dir, name)
		if err != nil {
			return Instructions{}, err
		}
		if revision != "new" {
			return Instructions{name, text, revision, mode}, nil
		}
	}
	return Instructions{"AGENTS.md", "", "new", 0600}, nil
}

// Save replaces only the guide the developer opened. Agents use workspace_write
// with its usual permission and approval checks.
func (i Instructions) Save(ctx context.Context, dir *os.Root, text string) error {
	if i.Name != "AGENTS.md" && i.Name != "CLAUDE.md" || !utf8.ValidString(text) || strings.ContainsRune(text, 0) || len(text) > 256<<10 {
		return refused
	}
	return replaceText(ctx, dir, i.Name, text, i.Revision, i.mode, nil)
}
