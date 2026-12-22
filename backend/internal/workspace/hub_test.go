package workspace

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	v1 "github.com/gaterook/gaterook/backend/contracts/desktop/v1"
	"github.com/gaterook/gaterook/backend/internal/grai"
)

func TestConsolePrivateInput(t *testing.T) {
	const method = "private.services.console"
	if v1.Methods[method] != "write" || v1.Methods["services.open"] != "" || v1.Methods["services.console"] != "" {
		t.Fatal("unexpected console method exposure")
	}
	s := runWorkspace(t)
	for _, input := range []string{
		`{}`, `{"pairing":null}`, `{"pairing":12}`, `{"pairing":"12345"}`, `{"pairing":"12x456"}`,
		`{"pairing":"1234567"}`, `{"Pairing":"123456"}`, `{"pairing":"","Pairing":"123456"}`, `{"pairing":"","url":"http://example.invalid"}`,
	} {
		if _, err := s.Handle(t.Context(), method, []byte(input)); !errors.Is(err, invalid) {
			t.Fatal("accepted invalid console request")
		}
	}
}

func TestHubOnlyStartsFromDesktop(t *testing.T) {
	s := runWorkspace(t)
	for _, method := range []string{"services.status", "services.refresh", "services.connect"} {
		if _, err := s.Handle(t.Context(), method, []byte("{}")); err == nil {
			t.Fatalf("renderer started GRAI using %s", method)
		}
	}
	if _, err := s.Handle(t.Context(), "private.services.start", []byte(`{"endpoint":"other"}`)); !errors.Is(err, invalid) {
		t.Fatal("accepted injected endpoint")
	}
}

func TestHubRecoversWithoutRendererAndCoalescesRequests(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var m serviceMonitor
		var jobs sync.WaitGroup
		var count atomic.Int32
		probe := func(context.Context) grai.Status {
			n := count.Add(1)
			if n < 3 {
				return grai.Status{State: "offline"}
			}
			if n == 4 {
				return grai.Status{State: "authorization"}
			}
			return grai.Status{State: "ready", Count: 2}
		}
		m.start(ctx, &jobs, probe)
		m.start(ctx, &jobs, probe)
		synctest.Wait()
		if count.Load() != 1 {
			t.Fatalf("startup probes %d", count.Load())
		}
		time.Sleep(31 * time.Second)
		synctest.Wait()
		if s, err := m.read(ctx, false); err != nil || s.State != "ready" || count.Load() != 3 {
			t.Fatal(s, err, count.Load())
		}
		time.Sleep(6 * time.Second)
		var readers sync.WaitGroup
		for range 10 {
			readers.Go(func() {
				if s, err := m.read(ctx, true); err != nil || s.State != "authorization" || s.Count != 0 {
					t.Error(s, err)
				}
			})
		}
		readers.Wait()
		synctest.Wait()
		if count.Load() != 4 {
			t.Fatalf("refresh probes %d", count.Load())
		}
		time.Sleep(61 * time.Second)
		synctest.Wait()
		if s, err := m.read(ctx, false); err != nil || s.State != "ready" || count.Load() != 5 {
			t.Fatal(s, err, count.Load())
		}
		cancel()
		jobs.Wait()
		if _, err := m.read(t.Context(), true); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	})
}

func TestHubReaderCancellationDoesNotInterruptStartup(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var jobs sync.WaitGroup
		var m serviceMonitor
		m.start(ctx, &jobs, func(ctx context.Context) grai.Status {
			select {
			case <-ctx.Done():
				return grai.Status{State: "offline"}
			case <-time.After(time.Second):
				return grai.Status{State: "ready"}
			}
		})
		reader, stop := context.WithCancel(ctx)
		stop()
		if _, err := m.read(reader, true); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		if s, err := m.read(ctx, false); err != nil || s.State != "ready" {
			t.Fatal(s, err)
		}
		cancel()
		jobs.Wait()
	})
}

// An installation takes longer than a reader waits. Readers see the step and
// then the result, and a retry in the meantime starts nothing twice.
func TestHubReportsInstallation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var jobs sync.WaitGroup
		var m serviceMonitor
		var count atomic.Int32
		m.start(ctx, &jobs, func(ctx context.Context) grai.Status {
			count.Add(1)
			m.report(grai.Status{State: "checking", Message: "Installing"})
			select {
			case <-ctx.Done():
				return grai.Status{State: "missing"}
			case <-time.After(2 * time.Minute):
				return grai.Status{State: "ready"}
			}
		})
		started := time.Now()
		if s, err := m.read(ctx, false); err != nil || s.State != "checking" || time.Since(started) != 0 {
			t.Fatal(s, err, time.Since(started))
		}
		if s, err := m.read(ctx, true); err != nil || s.State != "ready" || time.Since(started) != 2*time.Minute {
			t.Fatal(s, err, time.Since(started))
		}
		time.Sleep(30 * time.Second)
		if count.Load() != 1 {
			t.Fatal("repeated the installation", count.Load())
		}
		cancel()
		jobs.Wait()
	})
}

func TestPrivateAppInspectionRejectsInjectedTargets(t *testing.T) {
	s := runWorkspace(t)
	for _, raw := range []string{`{}`, `{"id":"unknown"}`, `{"id":"copilot","path":"/ignored"}`, `{"id":"cursor","url":"https://example.invalid"}`} {
		if _, err := s.Handle(t.Context(), "private.agent.inspect", []byte(raw)); !errors.Is(err, invalid) {
			t.Fatal("invalid inspection accepted")
		}
	}
	if _, err := s.Handle(t.Context(), "agent.cancel", []byte(`{"id":"cursor"}`)); !errors.Is(err, denied) {
		t.Fatal("only the desktop can resolve cancellation to a pending request")
	}
}
