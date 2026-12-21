package grai

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"

	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

var (
	pairingCode   = regexp.MustCompile(`^[0-9]{6}$`)
	instanceID    = regexp.MustCompile(`^[0-9a-f]{32}$`)
	ticketURL     = regexp.MustCompile(`^http://127\.0\.0\.1:([1-9][0-9]{3,4})/t/[0-9a-f]{64}$`)
	consoleDenied = errors.New("DENIED")
	incompatible  = errors.New("INCOMPATIBLE")
)

// ConsolePage is a single-use sign-in for the isolated desktop view. It
// must never be logged, persisted or sent to the workspace renderer.
type ConsolePage struct {
	URL string `json:"url"`
	PID int    `json:"pid"`
}

// Console authenticates the local installation independently of the
// agent's grant. The person may need this page to restore revoked access.
func Console(ctx context.Context, profile, pairing string) (ConsolePage, error) {
	if pairing != "" && !pairingCode.MatchString(pairing) {
		return ConsolePage{}, ipc.Invalid
	}
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	exe, _, meta, _, state := installation(probe, profile, false)
	cancel()
	if state.State == "incompatible" {
		return ConsolePage{}, incompatible
	}
	if state.State != "" {
		return ConsolePage{}, unavailable
	}
	return openConsole(ctx, exe, meta, pairing)
}

func openConsole(ctx context.Context, exe string, meta daemonInfo, pairing string) (ConsolePage, error) {
	if meta.GateRookConsole != 1 {
		return ConsolePage{}, incompatible
	}
	if !instanceID.MatchString(meta.Instance) {
		return ConsolePage{}, consoleDenied
	}

	conn, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", meta.Address)
	if err != nil {
		return ConsolePage{}, unavailable
	}
	defer conn.Close()
	alive := consolePeer(conn, meta.PID)
	if alive == nil {
		return ConsolePage{}, consoleDenied
	}
	// LOCAL_PEERPID is no longer available once GRAI closes the socket.
	// Recheck the process bound above and its metadata after the dialog.
	dir := filepath.Dir(meta.Address)
	return consoleExchange(ctx, conn, meta, pairing, func() bool {
		current, ok := validMetadata(dir)
		return ok && current == meta && privatePath(meta.Address, os.ModeSocket) &&
			absent(filepath.Join(dir, "uninstalling")) &&
			(pairing != "" || upgrade.TrustedDesktopParent()) &&
			upgrade.TrustedExecution(meta.PID, exe, upgrade.Target, upgrade.Services) && alive()
	})
}

func consoleExchange(ctx context.Context, conn net.Conn, meta daemonInfo, pairing string, trusted func() bool) (ConsolePage, error) {
	timeout := 10 * time.Second
	if pairing != "" {
		timeout = 70 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if conn.SetDeadline(deadline) != nil || !trusted() || ctx.Err() != nil {
		return ConsolePage{}, consoleDenied
	}
	req := struct {
		Channel  string `json:"channel"`
		Instance string `json:"instance"`
		Pairing  string `json:"pairing"`
	}{"gaterook-console-v1", meta.Instance, pairing}
	line, err := json.Marshal(req)
	if err != nil {
		return ConsolePage{}, consoleDenied
	}
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return ConsolePage{}, unavailable
	}

	// Require exactly one bounded JSON line followed by EOF. Do not return
	// daemon diagnostics or parser errors, which could contain the ticket.
	raw, err := io.ReadAll(io.LimitReader(conn, 1025))
	defer clear(raw)
	if err != nil || ctx.Err() != nil {
		return ConsolePage{}, unavailable
	}
	var reply map[string]string
	if len(raw) > 1024 || !bytes.HasSuffix(raw, []byte{'\n'}) || bytes.Count(raw, []byte{'\n'}) != 1 || json.Unmarshal(raw, &reply) != nil {
		return ConsolePage{}, consoleDenied
	}
	if len(reply) == 1 && reply["error"] == "CANCELLED" {
		return ConsolePage{}, context.Canceled
	}
	match := ticketURL.FindStringSubmatch(reply["url"])
	if len(reply) != 2 || reply["instance"] != meta.Instance || match == nil {
		return ConsolePage{}, consoleDenied
	}
	port, err := strconv.Atoi(match[1])
	if err != nil || port < 1024 || port > 65535 || !trusted() || ctx.Err() != nil {
		return ConsolePage{}, consoleDenied
	}
	return ConsolePage{URL: reply["url"], PID: meta.PID}, nil
}
