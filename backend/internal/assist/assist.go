// Package assist has the rules by which GateRook goes on with a task by itself. It reads no
// file, no clock and no model, so each rule can be tried with made-up facts. The workspace
// collects the facts and carries out what is decided here.
package assist

import "fmt"

// Step is what comes next in a task.
type Step string

const (
	// Rest leaves everything to the developer. There is nothing to do, or a reason to wait.
	Rest Step = ""
	// Continue lets the agent go on, after an error or because it has not finished.
	Continue Step = "continue"
	// Test has another agent try and read the work.
	Test Step = "test"
	// Fix gives the agent what the test has found.
	Fix Step = "fix"
	// Merge brings the tested work into the branch that the task started from.
	Merge Step = "merge"
)

// How often Assist tries the same thing before it asks. The first results of real tasks can
// correct these numbers.
const (
	MaxFixes = 3
	MaxIdle  = 2
	// MaxRetries is for an app that fails, with a longer pause each time, and for a test that
	// has to be made again.
	MaxRetries = 4
	// MaxTurns is for all steps since the developer wrote last.
	MaxTurns = 12
)

// Facts are what the core knows about a task whose agent rests.
type Facts struct {
	// Broken is true when the last turn ended with an error or with GateRook itself, and
	// Testing when that turn was a test.
	Broken, Testing bool
	// Changed is true while a repository has work that no other branch has.
	Changed bool
	// Unfinished is true when the agent says that something is left to do.
	Unfinished bool
	// Test is how the last test of exactly this work ended: passed, failed or blocked. It is
	// empty when nobody has tested this work, or when the test did not get to its end.
	Test string
	// Why the test could not be carried out.
	Why string
	// Merges tells whether Assist may merge in this project.
	Merges bool
	// Placed is true when the work is where it belongs already, as in a folder of the developer.
	Placed bool
	// Tried is true when a merge of exactly this work has begun before.
	Tried bool
	// Touches names what the developer keeps to themselves and this work changes, and Kinds what
	// it changes of all that a person may want to see. Into is the branch of the work when only
	// they merge there.
	Touches, Kinds []string
	Into           string
	// How often each has happened since the developer wrote last. Idle counts the steps in a
	// row that left the work as it was.
	Turns, Fixes, Idle, Retries int
}

// Decision is the next step. Why is for the developer, when Assist stops before the end. Yours
// is true when the work is ready, and only its merge is left to them.
type Decision struct {
	Step  Step
	Why   string
	Yours bool
}

func hold(format string, args ...any) Decision { return Decision{Why: fmt.Sprintf(format, args...)} }

// Next decides how a task goes on. The reasons to stop come first, because another turn would
// only cost.
func Next(f Facts) Decision {
	if f.Turns >= MaxTurns {
		return hold("Assist has taken %d steps without news from you.", f.Turns)
	}
	if f.Broken {
		if f.Retries >= MaxRetries {
			return hold("The AI app stopped with an error %d times.", f.Retries+1)
		}
		if f.Testing {
			return Decision{Step: Test}
		}
		return Decision{Step: Continue}
	}
	if f.Unfinished {
		if f.Idle >= MaxIdle {
			return hold("The agent says that it has not finished, and its last turns changed nothing.")
		}
		return Decision{Step: Continue}
	}
	if !f.Changed {
		return Decision{}
	}
	switch f.Test {
	case "failed":
		switch {
		case f.Fixes >= MaxFixes:
			return hold("The test still finds a problem after %d fixes.", f.Fixes)
		case f.Idle >= MaxIdle:
			return hold("The last fixes changed nothing.")
		}
		return Decision{Step: Fix}
	case "blocked":
		if f.Why == "" {
			f.Why = "The agent did not say why."
		}
		return hold("The work could not be tested. %s", f.Why)
	case "passed":
	default:
		if f.Retries >= MaxRetries {
			return hold("The test started %d times without a result for this work. Look whether it changes files.", f.Retries+1)
		}
		return Decision{Step: Test}
	}
	switch {
	case f.Placed:
		return Decision{}
	case f.Into != "":
		return Decision{Why: "The test passed. Only you merge into " + f.Into + ".", Yours: true}
	case len(f.Touches) > 0:
		return Decision{Why: "The test passed. This changes " + list(f.Touches) + ", so you merge it.", Yours: true}
	case !f.Merges:
		return Decision{Why: "The test passed. You merge in this project.", Yours: true}
	case f.Tried:
		return hold("The test passed, but the merge did not go through. The last answer says why.")
	}
	return Decision{Step: Merge}
}

func list(names []string) string {
	switch n := len(names); n {
	case 1:
		return names[0]
	case 2:
		return names[0] + " and " + names[1]
	default:
		text := ""
		for _, name := range names[:n-1] {
			text += name + ", "
		}
		return text + "and " + names[n-1]
	}
}
