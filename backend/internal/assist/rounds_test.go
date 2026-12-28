package assist

import (
	"slices"
	"testing"
	"time"
)

func TestWhenAssistLooksAround(t *testing.T) {
	zone := time.FixedZone("here", 2*3600)
	at := func(day, hour, minute int) time.Time { return time.Date(2026, 1, day, hour, minute, 0, 0, zone) }
	now := at(5, 14, 30)
	for name, c := range map[string]struct {
		look Look
		want time.Time
	}{
		"never before":                        {Look{Times: AfterWork}, now},
		"new work, long after":                {Look{Times: AfterWork, Last: at(5, 8, 0), Any: at(5, 8, 0), Changed: true}, now},
		"new work, soon after":                {Look{Times: AfterWork, Last: at(5, 13, 0), Any: at(5, 13, 0), Changed: true}, at(5, 17, 0)},
		"another project a moment ago":        {Look{Times: AfterWork, Last: at(4, 8, 0), Any: at(5, 14, 0), Changed: true}, at(5, 18, 0)},
		"never here, another a moment ago":    {Look{Times: AfterWork, Any: at(5, 14, 0)}, now},
		"nothing has changed":                 {Look{Times: AfterWork, Last: at(1, 8, 0), Any: at(1, 8, 0)}, time.Time{}},
		"too many ideas wait":                 {Look{Times: AfterWork, Changed: true, Ideas: MaxIdeas}, time.Time{}},
		"asked for all the same":              {Look{Times: AfterWork, Last: at(5, 14, 0), Any: at(5, 14, 0), Ideas: MaxIdeas, Wanted: true}, now},
		"only when asked":                     {Look{Times: Asked, Changed: true}, time.Time{}},
		"once a day, this morning was free":   {Look{Times: Daily, Hour: 9, Last: at(4, 9, 0), Changed: true}, now},
		"once a day, looked this morning":     {Look{Times: Daily, Hour: 9, Last: at(5, 9, 0), Changed: true}, at(6, 9, 0)},
		"once a day, later today":             {Look{Times: Daily, Hour: 20, Last: at(4, 20, 0), Changed: true}, at(5, 20, 0)},
		"once a day, missed for too long":     {Look{Times: Daily, Hour: 1, Last: at(3, 1, 0), Changed: true}, at(6, 1, 0)},
		"once a day, late but not too late":   {Look{Times: Daily, Hour: 20, Last: at(3, 20, 0), Changed: true}, at(5, 20, 0)},
		"once a day, nothing has changed":     {Look{Times: Daily, Hour: 9, Last: at(4, 9, 0)}, time.Time{}},
		"once a day, but never looked before": {Look{Times: Daily, Hour: 20}, now},
		"a script, a moment ago":              {Look{Times: Asked, Last: at(5, 14, 0), Any: at(5, 14, 0), Ideas: MaxIdeas, Heard: now}, now.Add(HookWait)},
		"a script, some minutes ago":          {Look{Times: Asked, Heard: at(5, 14, 20), Answered: at(5, 14, 0)}, now},
		"a script, after another look for it": {Look{Times: Asked, Heard: at(5, 14, 28), Answered: at(5, 14, 25)}, at(5, 14, 35)},
	} {
		if got := c.look.Due(now); !got.Equal(c.want) {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}

func TestWhichIdeasStay(t *testing.T) {
	for _, c := range []struct {
		shown, away int
		quiet       bool
	}{{1, 1, false}, {2, 2, true}, {19, 2, true}, {20, 2, false}, {40, 4, false}, {39, 4, true}} {
		if GoesQuiet(c.shown, c.away) != c.quiet {
			t.Errorf("%+v", c)
		}
	}
	kinds := []string{Better, Broken, Broken, Slow, Better}
	var got []string
	for _, i := range First(kinds) {
		got = append(got, kinds[i])
	}
	if !slices.Equal(got, []string{Broken, Slow, Better, Broken, Better}) {
		t.Error(got)
	}
	if n := Lines("--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-one\n+two\n+three\n same\n"); n != 3 {
		t.Error("lines:", n)
	}
}
