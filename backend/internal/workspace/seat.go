package workspace

import (
	"time"

	"github.com/gaterook/gaterook/backend/internal/agents"
)

// seat is who works in a run: the app with its account, and the session with what it used.
type seat struct {
	Choice           choice
	Binding, Session string
	Reports          bool          `json:",omitempty"`
	Recalled         time.Time     `json:",omitzero"`
	Spent            amount        `json:",omitzero"`
	Usage            *usage        `json:",omitempty"`
	Previous         *reading      `json:",omitempty"`
	Helped           agents.Tokens `json:",omitzero"`
	Past             []amount      `json:",omitempty"`
	Priced           time.Time     `json:",omitzero"`
}

// lend gives the run to another agent for one turn, in a session of its own. The agent of the
// run keeps its session and goes on with it afterwards.
func (r *run) lend(c choice, binding string) {
	r.Lent = &seat{Choice: choice{r.Agent, r.Model, r.Effort, r.Fast, r.Ultra}, Binding: r.Binding, Session: r.Session, Reports: r.Reports, Recalled: r.Recalled,
		Spent: amount{r.Tokens, r.Counts, r.Cost, r.Used}, Usage: r.Usage, Previous: r.Previous, Helped: r.Helped, Past: r.Past, Priced: r.Priced}
	// Nothing of it belongs to the past yet.
	r.Session, r.Tokens, r.Cost = "", 0, nil
	r.leave()
	r.Agent, r.Model, r.Effort, r.Fast, r.Ultra, r.Binding = c.Agent, c.Model, c.Effort, c.Fast, c.Ultra, binding
}

// giveBack ends the session of the agent that sat in. What it used stays counted.
func (r *run) giveBack() {
	own := r.Lent
	if own == nil {
		return
	}
	r.leave()
	r.Lent = nil
	c := own.Choice
	r.Agent, r.Model, r.Effort, r.Fast, r.Ultra, r.Binding = c.Agent, c.Model, c.Effort, c.Fast, c.Ultra, own.Binding
	r.Session, r.Reports, r.Recalled = own.Session, own.Reports, own.Recalled
	r.Tokens, r.Counts, r.Cost, r.Used = own.Spent.Tokens, own.Spent.Counts, own.Spent.Cost, own.Spent.Updated
	r.Usage, r.Previous, r.Helped, r.Past, r.Priced = own.Usage, own.Previous, own.Helped, own.Past, own.Priced
}

// part is what the agent of the run has used while another one sits in.
func (v *seat) part() part {
	return part{Agent: v.Choice.Agent, Binding: v.Binding, Session: v.Session, Model: v.Choice.Model, amount: v.Spent, Past: v.Past, Helped: v.Helped.Total, Priced: v.Priced}
}
