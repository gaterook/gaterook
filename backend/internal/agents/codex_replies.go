package agents

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"strconv"
	"strings"
	"sync"
)

// remark is what the developer says into a turn, with the pictures that belong to it.
type remark struct {
	text     string
	pictures []Picture
}

func (m remark) input() []fields { return codexInput(Request{Prompt: m.text, Pictures: m.pictures}) }

// replies takes what the developer says while a turn of Codex goes on: answers to the
// questions that Codex asks without waiting, and queued messages. Each
// goes into the turn. The turn can end at that moment, so nothing counts as delivered
// before Codex has confirmed it.
type replies struct {
	s            *session
	thread, turn string
	ctx          context.Context
	cancel       context.CancelFunc
	work         sync.WaitGroup

	mu   sync.Mutex
	over bool
	// What Codex has not confirmed, by the ID of its request, and what the turn did not take.
	queued string
	sent   map[string]remark
	late   []remark
}

func newReplies(ctx context.Context, s *session, thread, turn string, req Request) *replies {
	ctx, cancel := context.WithCancel(ctx)
	r := &replies{s: s, thread: thread, turn: turn, ctx: ctx, cancel: cancel, sent: map[string]remark{}}
	r.listen(req)
	if req.hasThreads() && req.current != nil {
		r.work.Go(func() { r.listenNotes(req) })
	}
	return r
}

// Notes can wake the working agent, but can never start a turn. They have no
// entry in sent, so a rejection by Codex never puts one among the late replies.
func (r *replies) listenNotes(req Request) {
	for {
		select {
		case <-r.ctx.Done():
			return
		case text, ok := <-req.Threads.Notes:
			if !ok || r.ctx.Err() != nil || !req.current() {
				return
			}
			r.steer("note-"+rand.Text(), remark{text: text})
		}
	}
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
		r.deliver(remark{text: strings.Join(said, "\n\n")}, false)
	})
	return true
}

// listen takes one message at a time. Only a successful acknowledgement starts
// the next read, so a rejected message goes first into the following turn.
func (r *replies) listen(req Request) {
	if req.Next == nil {
		return
	}
	r.work.Go(func() {
		if text, pictures, err := req.Next(r.ctx); err == nil && (req.current == nil || req.current()) {
			r.deliver(remark{text, pictures}, true)
		}
	})
}

func (r *replies) deliver(m remark, queued bool) {
	id := "steer-" + rand.Text()
	r.mu.Lock()
	over := r.over
	if over {
		r.late = append(r.late, m)
	} else {
		r.sent[id] = m
		if queued {
			r.queued = id
		}
	}
	r.mu.Unlock()
	if !over {
		r.steer(id, m)
	}
}

func (r *replies) steer(id string, m remark) {
	r.s.send(fields{"id": id, "method": "turn/steer", "params": fields{"threadId": r.thread, "expectedTurnId": r.turn, "input": m.input()}})
}

// confirmed reports whether Codex accepted a queued message and can take another.
func (r *replies) confirmed(f frame) bool {
	var id string
	json.Unmarshal(f.ID, &id)
	r.mu.Lock()
	defer r.mu.Unlock()
	if m, ok := r.sent[id]; ok && f.Error != nil {
		r.late = append(r.late, m)
	}
	delete(r.sent, id)
	if id == "" || id != r.queued {
		return false
	}
	r.queued = ""
	return f.Error == nil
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
func (r *replies) close() remark {
	r.mu.Lock()
	r.over = true
	r.mu.Unlock()
	r.cancel()
	r.work.Wait()
	var all remark
	for i, m := range r.late {
		if i > 0 {
			all.text += "\n\n"
		}
		all.text += m.text
		all.pictures = append(all.pictures, m.pictures...)
	}
	return all
}
