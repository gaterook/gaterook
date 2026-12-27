package workspace

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

// An app sends its answer in many small parts. They are stored together, in their order, and before whatever follows.
func TestPartsOfATextAreStoredTogether(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var mu sync.Mutex
		var list []string
		p := &pieces{store: func(text string) {
			mu.Lock()
			defer mu.Unlock()
			list = append(list, text)
		}}
		stored := func() string {
			mu.Lock()
			defer mu.Unlock()
			return strings.Join(list, "|")
		}
		for range 40 {
			p.add("a")
			time.Sleep(10 * time.Millisecond)
		}
		if got := stored(); got != "" {
			t.Fatal("stored too early", got)
		}
		time.Sleep(gather)
		p.add("b")
		p.flush()
		p.flush()
		time.Sleep(2 * gather)
		if got := stored(); got != strings.Repeat("a", 40)+"|b" {
			t.Fatal(got)
		}
	})
}

// A stop, a failure and the end of a turn lose nothing of what the agent has said before.
func TestTheLastPartOfATextIsKept(t *testing.T) {
	for name, end := range map[string]error{"finished": nil, "failed": errors.New("lost the app")} {
		t.Run(name, func(t *testing.T) {
			atDesk(t, func(d *desk) {
				_, err := d.s.direct(d.Context(), "run.send", encodeRun(d.T, command{ID: "run", Revision: 1, Text: "Cancel the order"}), oneModel("codex account"),
					func(_ context.Context, _ agents.Request, emit func(agents.Event)) error {
						emit(agents.Event{Kind: "message", Text: "I look "})
						emit(agents.Event{Kind: "delta", Text: "at the "})
						emit(agents.Event{Kind: "delta", Text: "order."})
						emit(agents.Event{Kind: "step", Step: &agents.Step{Kind: "read", Name: "order.go"}})
						emit(agents.Event{Kind: "delta", Text: "It is cancelled."})
						return end
					})
				if err != nil {
					d.Fatal(err)
				}
				d.quiet()
				var said []string
				for _, m := range storedRun(d.T, d.s).Messages {
					if m.Role == "codex" {
						said = append(said, m.Text)
					}
				}
				if got := strings.Join(said, "|"); !strings.HasSuffix(got, "I look at the order.|It is cancelled.") {
					d.Fatal(got)
				}
			})
		})
	}
}
