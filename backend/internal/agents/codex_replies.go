package agents

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"strconv"
	"strings"
	"sync"
)

// replies takes what the developer says while a turn of Codex goes on: answers to the
// questions that Codex asks without waiting, and messages for as long as it sleeps. Each
// goes into the turn. The turn can end at that moment, so nothing counts as delivered
// before Codex has confirmed it.
type replies struct {
	s            *session
	thread, turn string
	ctx          context.Context
	cancel       context.CancelFunc
	work         sync.WaitGroup
	// What ends the wait for a message when Codex wakes up.
	asleep map[string]context.CancelFunc

	mu   sync.Mutex
	over bool
	// What Codex has not confirmed, by the ID of its request, and what the turn did not take.
	sent map[string]string
	late []string
}

func newReplies(ctx context.Context, s *session, thread, turn string) *replies {
	ctx, cancel := context.WithCancel(ctx)
	return &replies{s: s, thread: thread, turn: turn, ctx: ctx, cancel: cancel, asleep: map[string]context.CancelFunc{}, sent: map[string]string{}}
}

// asked lists the questions that came with a message of Codex.
func (n notification) asked() []Question {
	list := make([]Question, len(n.Item.Questions))
	for i, q := range n.Item.Questions {
		list[i] = Question{ID: strconv.Itoa(i), Title: q.Title, Options: append([]string{}, q.Options...)}
	}
	return list
}

// ask shows the questions while Codex goes on. It is false when a card cannot hold them,
// and their text is all that the developer sees.
func (r *replies) ask(req Request, text string, list []Question) bool {
	if req.Ask == nil || !showable(list) {
		return false
	}
	list[0].Unanswered = text
	r.work.Go(func() {
		answers, err := req.Ask(r.ctx, list)
		if err != nil || req.current != nil && !req.current() {
			return
		}
		said := make([]string, len(list))
		for i, q := range list {
			said[i] = q.Title + "\n" + answers[q.ID]
		}
		r.deliver(strings.Join(said, "\n\n"))
	})
	return true
}

// wait passes on the next message of the developer. A sleep of Codex can last for hours,
// and only new input ends it.
func (r *replies) wait(sleep string, req Request) {
	if req.Next == nil {
		return
	}
	ctx, cancel := context.WithCancel(r.ctx)
	r.asleep[sleep] = cancel
	r.work.Go(func() {
		if text, err := req.Next(ctx); err == nil {
			r.deliver(text)
		}
	})
}

func (r *replies) wake(sleep string) {
	if cancel := r.asleep[sleep]; cancel != nil {
		cancel()
	}
}

func (r *replies) deliver(text string) {
	id := "steer-" + rand.Text()
	r.mu.Lock()
	over := r.over
	if over {
		r.late = append(r.late, text)
	} else {
		r.sent[id] = text
	}
	r.mu.Unlock()
	if !over {
		r.s.send(fields{"id": id, "method": "turn/steer", "params": fields{"threadId": r.thread, "expectedTurnId": r.turn, "input": []fields{{"type": "text", "text": text}}}})
	}
}

// confirmed reads what Codex says to a message for its turn.
func (r *replies) confirmed(f frame) {
	var id string
	json.Unmarshal(f.ID, &id)
	r.mu.Lock()
	defer r.mu.Unlock()
	if text, ok := r.sent[id]; ok && f.Error != nil {
		r.late = append(r.late, text)
	}
	delete(r.sent, id)
}

// settle ends the deliveries into a turn that is over. It is false for as long as Codex
// owes an answer to one of them.
func (r *replies) settle() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.over = len(r.sent) == 0
	return r.over
}

// close takes the open questions back. It returns what the turn did not take.
func (r *replies) close() string {
	r.mu.Lock()
	r.over = true
	r.mu.Unlock()
	r.cancel()
	r.work.Wait()
	return strings.Join(r.late, "\n\n")
}
