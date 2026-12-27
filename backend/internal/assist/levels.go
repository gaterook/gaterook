package assist

import (
	"fmt"
	"slices"
)

// Level is how far Assist goes by itself. Each level adds to the one before, and none releases.
type Level string

const (
	// Ideas only finds what to improve.
	Ideas Level = "ideas"
	// Review tests what the developer has started and has it repaired.
	Review Level = "review"
	// Merging also merges what passed.
	Merging Level = "merge"
	// Autopilot also takes new tasks.
	Autopilot Level = "autopilot"
)

var levels = []Level{Ideas, Review, Merging, Autopilot}

// Valid tells whether a level is one of these.
func (l Level) Valid() bool { return slices.Contains(levels, l) }

// Reaches tells whether a level includes another one.
func (l Level) Reaches(other Level) bool {
	return l.Valid() && slices.Index(levels, l) >= slices.Index(levels, other)
}

// Lower is the level that goes less far. An unknown one changes nothing.
func (l Level) Lower(other Level) Level {
	if other.Valid() && !other.Reaches(l) {
		return other
	}
	return l
}

// When Autopilot takes nothing new. What has begun goes on.
const (
	// MaxWaiting is how many things may wait for the developer. More finished work would only
	// pile up, because people are the narrow place.
	MaxWaiting = 5
	// MaxReady is how many changes may wait for a release. A small one is easier to check, and
	// easier to take back.
	MaxReady = 10
	// MaxLost is how many tasks in a row may miss their end.
	MaxLost = 3
)

// Line is what the core knows about the tasks before Autopilot takes another one.
type Line struct {
	// Waiting counts what needs the developer: questions, and work that is left to them.
	Waiting int
	// Failing names the project whose branch does not pass its checks at the moment.
	Failing string
	// Ready counts the changes of the project that wait for its release.
	Ready int
	// Lost counts the last tasks in a row that did not reach their end.
	Lost int
}

// Brake says why Autopilot takes nothing new, or nothing.
func Brake(l Line) string {
	switch {
	case l.Lost >= MaxLost:
		return fmt.Sprintf("Takes nothing new, because the last %d tasks did not reach their end.", l.Lost)
	case l.Failing != "":
		return "Takes nothing new until " + l.Failing + " passes its checks again."
	case l.Waiting >= MaxWaiting:
		return fmt.Sprintf("Takes nothing new while %d things wait for you.", l.Waiting)
	case l.Ready >= MaxReady:
		return fmt.Sprintf("Takes nothing new until you release. %d changes are ready.", l.Ready)
	}
	return ""
}
