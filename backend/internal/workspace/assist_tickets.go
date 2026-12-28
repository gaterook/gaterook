package workspace

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/gaterook/gaterook/backend/internal/assist"
	"github.com/gaterook/gaterook/backend/internal/trackers"
)

// The ticket of a task follows the work of Assist: In Progress when Autopilot has begun it, In
// Review when only the developer or a release is left, and Done with the release that they have
// started. A ticket that the team has moved somewhere else stays there.

// maxMoves is how often in a row a ticket may refuse its next status.
const maxMoves = 5

// movedTicket tells the window which ticket has another status now, so it reads that one again.
type movedTicket struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

// statusFor picks the status that a ticket gets next. It returns nil when the ticket is fine
// where it is, or when the person has to choose.
type statusFor func(trackers.Issue) *trackers.Transition

func transition(i trackers.Issue, fits func(name string, t trackers.Transition) bool) *trackers.Transition {
	at := slices.IndexFunc(i.Transitions, func(t trackers.Transition) bool { return fits(strings.ToLower(strings.TrimSpace(t.Name)), t) })
	if at < 0 {
		return nil
	}
	return &i.Transitions[at]
}

// startsWork is the status of a ticket whose work has begun. The window does the same after a
// start of the developer.
func startsWork(i trackers.Issue) *trackers.Transition {
	if i.Phase != "todo" {
		return nil
	}
	return transition(i, func(name string, _ trackers.Transition) bool { return name == "in progress" })
}

// startsReview is the status of a ticket whose work is finished.
func startsReview(i trackers.Issue) *trackers.Transition {
	if i.Phase != "todo" && !strings.EqualFold(strings.TrimSpace(i.Status), "in progress") {
		return nil
	}
	if t := transition(i, func(name string, _ trackers.Transition) bool { return name == "in review" }); t != nil {
		return t
	}
	return transition(i, func(name string, t trackers.Transition) bool {
		return t.Phase != "done" && slices.Contains(strings.Fields(name), "review")
	})
}

// closes is the only final status of a ticket, or the one that is called Done.
func closes(i trackers.Issue) *trackers.Transition {
	if i.Phase == "done" {
		return nil
	}
	var finals []trackers.Transition
	for _, t := range i.Transitions {
		if t.Phase == "done" {
			finals = append(finals, t)
		}
	}
	if len(finals) == 1 {
		return &finals[0]
	}
	return transition(i, func(name string, t trackers.Transition) bool { return t.Phase == "done" && name == "done" })
}

// moveTicket gives a ticket its next status, and tells whether it has got one.
func (s *Service) moveTicket(ctx context.Context, id string, next statusFor) (bool, error) {
	for tries := 0; ; tries++ {
		issue, err := s.wholeIssue(ctx, id)
		if err != nil {
			return false, err
		}
		to := next(issue)
		if to == nil {
			return false, nil
		}
		if s.desk.move != nil {
			err = s.desk.move(ctx, issue.ID, to.Name)
		} else {
			raw, _ := json.Marshal(map[string]string{"id": issue.ID, "revision": issue.Revision, "status": to.ID})
			var moved any
			moved, err = s.binding(ctx, "issue.transition", raw)
			s.hear("issue.transition", raw, moved, err)
		}
		if err == nil {
			s.mu.Lock()
			defer s.mu.Unlock()
			list := slices.DeleteFunc(slices.Clone(s.pilot.moved), func(m movedTicket) bool { return m.ID == issue.ID })
			s.pilot.moved = append(list[max(0, len(list)-49):], movedTicket{issue.ID, to.Name})
			s.pilot.touch()
			return true, nil
		}
		// Somebody can have changed the ticket at the same moment.
		if err.Error() != stale.Error() || tries > 0 {
			return false, err
		}
	}
}

// wholeIssue reads a ticket with everything around it, such as the statuses that it can get.
func (s *Service) wholeIssue(ctx context.Context, id string) (trackers.Issue, error) {
	if s.desk.read != nil {
		return s.desk.read(ctx, id)
	}
	raw, _ := json.Marshal(map[string]string{"id": id})
	view, err := s.ask(ctx, "issue.get", raw)
	if err != nil {
		return trackers.Issue{}, err
	}
	issue, ok := view.(trackers.Issue)
	if !ok {
		return trackers.Issue{}, stale
	}
	return issue, nil
}

// finishes tells whether Assist has brought a task as far as it goes, and its ticket does not say so.
func (r *run) finishes() bool {
	d := r.Driven
	return r.Mode == assistMode && r.Kind == "" && r.Ticket != "" && !d.Going && !d.Told && (d.Yours || d.Step == assist.Merge && r.Status == "Merged")
}

// tellReviews moves the tickets of finished work to In Review. It returns when it has to look again.
func (s *Service) tellReviews(ctx context.Context) (next time.Time) {
	s.mu.Lock()
	st, _, err := s.read()
	s.mu.Unlock()
	if err != nil {
		return next
	}
	for i := range st.Runs {
		r := &st.Runs[i]
		if !r.finishes() || s.pilot.refused[r.Ticket] >= maxMoves {
			continue
		}
		if _, err := s.moveTicket(ctx, r.Ticket, startsReview); err != nil {
			if ctx.Err() != nil {
				return next
			}
			// The ticket system can be out of reach for a while.
			s.pilot.refused[r.Ticket]++
			next = time.Now().Add(queuePause)
			continue
		}
		delete(s.pilot.refused, r.Ticket)
		s.mu.Lock()
		if st, n, err := s.read(); err == nil {
			// The developer can have written in the meantime. Their words start a new round.
			if now := st.find(r.ID); now != nil && now.Revision == r.Revision && now.finishes() {
				now.Driven.Told = true
				_ = s.DB.Put("state", n, st)
			}
		}
		s.mu.Unlock()
	}
	return next
}

// ticketsOf lists the tickets of the tasks in a release, each one once.
func (st *state) ticketsOf(tasks []string) []string {
	list := []string{}
	for _, id := range tasks {
		if r := st.find(id); r != nil && r.Ticket != "" && !slices.Contains(list, r.Ticket) {
			list = append(list, r.Ticket)
		}
	}
	return list
}

// closeTickets closes the tickets of a release that is out. One that does not close stays for the
// developer, whose window offers it.
func (s *Service) closeTickets(ctx context.Context, tickets []string) {
	for _, id := range tickets {
		if _, _ = s.moveTicket(ctx, id, closes); ctx.Err() != nil {
			return
		}
	}
}
