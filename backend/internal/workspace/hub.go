package workspace

import (
	"context"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/grai"
)

// The unlocked desktop owns a single discovery loop. Its status is only a
// display hint. Agent tools revalidate access with GRAI at execution time.
type serviceMonitor struct {
	once    sync.Once
	mu      sync.Mutex
	done    <-chan struct{}
	refresh chan struct{}
	pending chan struct{}
	last    grai.Status
	checked time.Time
}

func (m *serviceMonitor) start(ctx context.Context, jobs *sync.WaitGroup, probe func(context.Context) grai.Status) {
	m.once.Do(func() {
		m.mu.Lock()
		m.done = ctx.Done()
		m.refresh = make(chan struct{}, 1)
		m.pending = make(chan struct{})
		m.mu.Unlock()
		jobs.Add(1)
		go func() {
			defer jobs.Done()
			backoff := 10 * time.Second
			for ctx.Err() == nil {
				check, cancel := context.WithTimeout(ctx, 5*time.Minute) // A slow download of GRAI.
				status := probe(check)
				cancel()
				m.mu.Lock()
				// A refresh requested during a scheduled check can use
				// this result. Never run another probe just for that reader.
				select {
				case <-m.refresh:
				default:
				}
				m.last, m.checked = status, time.Now()
				if m.pending != nil {
					close(m.pending)
					m.pending = nil
				}
				m.mu.Unlock()
				delay := time.Minute
				switch status.State {
				case "offline", "unavailable", "missing", "outdated":
					delay = backoff
					backoff = min(time.Minute*2, backoff*2)
				default:
					backoff = 10 * time.Second
				}
				select {
				case <-ctx.Done():
					return
				case <-m.refresh:
				case <-time.After(delay):
				}
			}
		}()
	})
}

// report shows a step of a check that takes longer, such as a download.
func (m *serviceMonitor) report(status grai.Status) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.last = status
	if m.pending != nil {
		close(m.pending)
		m.pending = nil
	}
}

func (m *serviceMonitor) read(ctx context.Context, refresh bool) (grai.Status, error) {
	m.mu.Lock()
	if m.refresh == nil {
		m.mu.Unlock()
		return grai.Status{}, denied
	}
	select {
	case <-m.done:
		m.mu.Unlock()
		return grai.Status{}, context.Canceled
	default:
	}
	if refresh && m.pending == nil && time.Since(m.checked) >= 5*time.Second {
		m.pending = make(chan struct{})
		select {
		case m.refresh <- struct{}{}:
		default:
		}
	}
	pending := m.pending
	m.mu.Unlock()
	if pending != nil {
		select {
		case <-m.done:
			return grai.Status{}, context.Canceled
		case <-ctx.Done():
			return grai.Status{}, ctx.Err()
		case <-pending:
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.last, nil
}
