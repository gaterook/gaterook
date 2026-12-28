package assist

import (
	"slices"
	"time"
)

// When Assist looks around by itself.
const (
	// AfterWork is after new work has reached the base branch.
	AfterWork = "work"
	// Daily is once a day at a time that the developer has chosen.
	Daily = "daily"
	// Asked is only when the developer says so.
	Asked = "asked"
)

// Times lists all of them.
func Times() []string { return []string{AfterWork, Daily, Asked} }

const (
	// RoundPause is the least time between two looks after new work.
	RoundPause = 4 * time.Hour
	// HookWait is how long a look waits after a script has asked for it, because others often
	// follow. HookPause is the least time between two such looks at a project.
	HookWait  = 20 * time.Second
	HookPause = 10 * time.Minute
	// CatchUp is how late a daily look still helps, for example after the computer slept.
	CatchUp = 12 * time.Hour
	// MaxIdeas is how many ideas may wait. More would only pile up.
	MaxIdeas = 10
	// MaxFound is how many an agent reports in one look.
	MaxFound = 5
	// IdeaAge is how long an idea stays that nobody has touched.
	IdeaAge = 14 * 24 * time.Hour
	// SmallFixes is how many small ones Assist fixes in a day without a ticket, and SmallLines
	// how many lines such a fix may change.
	SmallFixes = 2
	SmallLines = 60
)

// Look is what the core knows before Assist looks around in a project.
type Look struct {
	// When it looks by itself, and at which hour once a day.
	Times string
	Hour  int
	// Last is when it looked at this project last, and Any when it looked at any project.
	Last, Any time.Time
	// Changed is true when the base branch has other commits than at the last look.
	Changed bool
	// Wanted is true when the developer has asked for it.
	Wanted bool
	// Heard is when a script of the developer asked for a look that nobody has begun, and Answered
	// when the last look for a script began.
	Heard, Answered time.Time
	// Ideas counts those that wait already.
	Ideas int
}

// Due tells when Assist looks around next. Zero means that nothing but news can bring it.
func (l Look) Due(now time.Time) time.Time {
	switch {
	case l.Wanted:
		return now
	case !l.Heard.IsZero():
		at := l.Heard.Add(HookWait)
		if next := l.Answered.Add(HookPause); next.After(at) {
			at = next
		}
		if at.Before(now) {
			return now
		}
		return at
	case l.Ideas >= MaxIdeas, l.Times == Asked:
		return time.Time{}
	case l.Last.IsZero():
		// The first look at a project waits for no other one.
		return now
	case !l.Changed:
		return time.Time{}
	}
	if l.Times == Daily {
		slot := time.Date(now.Year(), now.Month(), now.Day(), l.Hour, 0, 0, 0, now.Location())
		if slot.After(now) {
			slot = slot.AddDate(0, 0, -1)
		}
		if l.Last.Before(slot) && now.Sub(slot) <= CatchUp {
			return now
		}
		return slot.AddDate(0, 0, 1)
	}
	if at := l.Any.Add(RoundPause); at.After(now) {
		return at
	}
	return now
}

// GoesQuiet tells whether the developer does not want a kind of ideas. The first one that they
// send away says nothing yet.
func GoesQuiet(shown, away int) bool { return away >= 2 && away*10 > shown }

// Lines counts the added and removed lines of a patch.
func Lines(patch string) int {
	_, _, lines := changes(patch)
	return lines
}

// First orders ideas for a place that has room for a few: each kind once, in the order of Kinds,
// and then the rest.
func First(kinds []string) []int {
	at := make([]int, len(kinds))
	for i := range at {
		at[i] = i
	}
	seen := map[string]int{}
	turn := make([]int, len(kinds))
	for i, kind := range kinds {
		turn[i] = seen[kind]
		seen[kind]++
	}
	slices.SortStableFunc(at, func(a, b int) int {
		if turn[a] != turn[b] {
			return turn[a] - turn[b]
		}
		return slices.Index(Kinds(), kinds[a]) - slices.Index(Kinds(), kinds[b])
	})
	return at
}
