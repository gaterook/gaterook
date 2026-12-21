// Build separately with -tags legacyexport. This command never receives a
// path, key, server address or approval through process arguments.
package main

import (
	"context"
	"fmt"
	"github.com/gaterook/gaterook/backend/internal/migration"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"os"
	"time"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	var scopes []string
	var read migration.Reader
	switch os.Args[1] {
	case "services":
		scopes = []string{upgrade.Services}
		read = migration.WithUnlockedServices
	case "trackers":
		scopes = []string{upgrade.Trackers}
		read = migration.WithUnlockedTrackers
	case "history":
		scopes = []string{upgrade.History}
		read = migration.WithUnlockedHistory
	case "all":
		scopes = []string{upgrade.Services, upgrade.Trackers, upgrade.History}
		read = migration.WithUnlockedLegacy
	default:
		os.Exit(2)
	}
	err := migration.RunExport(ctx, read, scopes, func(p string, r upgrade.Receipt) {
		fmt.Printf("%s inventory=%d disabled=%d review=%d mapped=%d blocked=%d credentials=%d renamed=%d\n", p, r.Inventory, r.Disabled, r.NeedsAction, r.AlreadyMapped, r.Blocked, r.Credentials, r.Renamed)
	})
	if err != nil {
		switch err.Error() {
		case "LEGACY_UNLOCK_REQUIRED", "LEGACY_INTEGRITY", "LEGACY_LIMIT", "SOURCE_BUSY", "SOURCE_CHANGED", "TRUST_FAILED":
			fmt.Fprintln(os.Stderr, err.Error())
		default:
			fmt.Fprintln(os.Stderr, "TRANSFER_DENIED")
		}
		os.Exit(1)
	}
}
