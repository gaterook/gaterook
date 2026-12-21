package migration

import (
	"context"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"testing"
)

// Only the isolated cross-repository test runner provisions an authority.
// WithLegacy is test-only and requires a synthetic clear-key fixture.
func TestSyntheticTransfer(t *testing.T) {
	if upgrade.Authority == "" {
		t.Skip("requires the isolated pairing harness")
	}
	err := RunExport(t.Context(), func(ctx context.Context, h string, c func(*LegacySnapshot) error) error {
		return WithLegacy(ctx, h, nil, c)
	}, []string{upgrade.Services, upgrade.Trackers, upgrade.History}, func(p string, r upgrade.Receipt) {
		t.Logf("%s inventory=%d disabled=%d review=%d blocked=%d credentials=%d", p, r.Inventory, r.Disabled, r.NeedsAction, r.Blocked, r.Credentials)
		if r.Blocked != 0 || r.Inventory == 0 || p != upgrade.History && r.Credentials != 1 {
			t.Error("missing protected data")
		}
	})
	if err != nil {
		t.Fatal("exchange rejected")
	}
}
