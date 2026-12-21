package migration

import (
	"context"
	"fmt"
	"io"
	"maps"
	"os"
	"slices"

	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

type Reader func(context.Context, string, func(*LegacySnapshot) error) error

// RunExport locks and unlocks the source once. The approved readers do not
// share a destination descriptor, signing key, challenge or manifest.
func RunExport(ctx context.Context, read Reader, scopes []string, report func(string, upgrade.Receipt)) error {
	var sessions []*upgrade.Channel
	for i, purpose := range scopes {
		c, err := upgrade.Open(ctx, upgrade.Source, purpose, uintptr(3+i*2))
		if err != nil {
			return upgrade.Denied
		}
		defer c.Close()
		if len(sessions) > 0 && sessions[0].Home != c.Home {
			return upgrade.Denied
		}
		sessions = append(sessions, c)
	}
	if len(sessions) == 0 || upgrade.PrivateDirectory(sessions[0].Home) != nil {
		return upgrade.Denied
	}
	return read(ctx, sessions[0].Home, func(s *LegacySnapshot) error {
		var failure error
		for _, c := range sessions {
			if c.Grant.Rehearsal && c.Fresh() == nil && s.Check() == nil {
				reportRehearsal(os.Stdout, c.Grant.Purpose, s)
			}
			receipt, err := Export(c, s)
			if err != nil {
				failure = upgrade.Denied
				continue
			}
			report(c.Grant.Purpose, receipt)
		}
		return failure
	})
}

// Only a pinned, signed rehearsal can print a breakdown. Every key is a
// constant from the reader, never a name, source identifier or raw error.
func reportRehearsal(out io.Writer, purpose string, s *LegacySnapshot) {
	counts := map[string]int{}
	add := func(kind, code string) {
		switch code {
		case "":
			code = "VERIFIED"
		case rowIntegrity, secretIntegrity, dependencyReview, externalReference, needsSignIn, "ORIGIN_REVIEW", "UNSUPPORTED_TYPE", "HISTORY_SEQUENCE", "HISTORY_INTEGRITY":
		default:
			code = "BLOCKED"
		}
		counts[kind+" "+code]++
	}
	switch purpose {
	case upgrade.Services:
		for _, row := range s.Services {
			add("connection", row.Reason)
		}
	case upgrade.Trackers:
		for _, row := range s.Trackers {
			add("tracker", row.Reason)
		}
	case upgrade.History:
		for _, row := range s.Accounts {
			add("account", row.Reason)
		}
		for _, row := range s.Scopes {
			add("scope", row.Reason)
		}
		for _, row := range s.Workflows {
			add("workflow", row.Reason)
		}
		for _, row := range s.Runs {
			add("run", row.Reason)
			if row.TranscriptIssue != "" {
				add("header-only", row.TranscriptIssue)
			}
			for _, event := range row.Events {
				if event.Redacted {
					counts["dialogue REDACTED"]++
				} else {
					counts["dialogue VERIFIED"]++
				}
			}
		}
	}
	for _, k := range slices.Sorted(maps.Keys(counts)) {
		fmt.Fprintf(out, "rehearsal %s count=%d\n", k, counts[k])
	}
}
