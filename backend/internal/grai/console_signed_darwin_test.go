//go:build darwin && cgo

package grai

import (
	"context"
	"net"
	"os"
	"testing"
	"time"

	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

func TestLiveReadOnlyProbeConsoleIdentity(t *testing.T) {
	if os.Getenv("GATEROOK_TEST_EXISTING_GRAI") != "1" {
		t.Skip("requires a signed CLI and existing current daemon")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	exe, _, meta, _, state := installation(ctx, "", false)
	if state.State != "" {
		t.Fatal("missing verified GRAI installation", state.State)
	}
	if meta.GateRookConsole != 1 {
		t.Skip("the daemon does not support the embedded console")
	}
	// Verify the same live guest as a console sign-in, without requesting
	// a ticket, registering a client or prompting the person.
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", meta.Address)
	if err != nil {
		t.Fatal("could not connect to the running daemon")
	}
	defer conn.Close()
	alive := consolePeer(conn, meta.PID)
	if alive == nil || !upgrade.TrustedExecution(meta.PID, exe, upgrade.Target, upgrade.Services) || !alive() {
		t.Fatal("the live GRAI daemon did not match the signed CLI")
	}
}
