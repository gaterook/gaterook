package workspace

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/github"
	"github.com/gaterook/gaterook/backend/internal/ipc"
	"github.com/gaterook/gaterook/backend/internal/programs"
)

// tools holds the downloads and the sign-in that go on between two requests.
type tools struct {
	mu        sync.Mutex
	downloads map[string]*programs.Job
	signIn    *github.SignIn
}

// patience is how long one request waits for a download or a sign-in. Then the
// window asks again.
var patience = 25 * time.Second

// program offers, installs and signs in the tools that GateRook uses for Git and
// GitHub. Only the desktop calls it, after its native question.
func (s *Service) program(ctx context.Context, method string, raw []byte) (any, error) {
	var p struct{ ID string }
	named := method == "private.program.offer" || method == "private.program.install"
	if ipc.Decode(raw, &p) != nil || named != slices.Contains([]string{"git", "gh"}, p.ID) {
		return nil, invalid
	}
	switch method {
	case "private.program.offer":
		// The person can have installed it meanwhile.
		if _, err := programs.First(ctx, p.ID); err == nil {
			return map[string]bool{"ready": true}, nil
		}
		return programs.Offer(p.ID)
	case "private.program.install":
		return s.tools.install(ctx, s.Ctx, p.ID, programs.Install)
	case "private.github.begin":
		return s.tools.begin(s.Ctx)
	case "private.github.finish":
		return s.tools.finish(ctx)
	}
	s.tools.mu.Lock()
	defer s.tools.mu.Unlock()
	if s.tools.signIn != nil {
		s.tools.signIn.Stop()
		s.tools.signIn = nil
	}
	return true, nil
}

// end stops what still runs when the application closes.
func (t *tools) end() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, job := range t.downloads {
		job.Stop()
	}
	if t.signIn != nil {
		t.signIn.Stop()
	}
}

// install starts a download or joins the one that runs. It goes on without the
// window that asked for it: the next one finds the program.
func (t *tools) install(ctx, life context.Context, name string, fetch func(context.Context, string) error) (any, error) {
	t.mu.Lock()
	job := t.downloads[name]
	if job == nil {
		job = programs.Start(life, func(ctx context.Context) error { return fetch(ctx, name) })
		if t.downloads == nil {
			t.downloads = map[string]*programs.Job{}
		}
		t.downloads[name] = job
	}
	t.mu.Unlock()
	limited, cancel := context.WithTimeout(context.WithoutCancel(ctx), patience)
	defer cancel()
	done, err := job.Wait(limited)
	if done || err != nil {
		t.mu.Lock()
		if t.downloads[name] == job {
			delete(t.downloads, name)
		}
		t.mu.Unlock()
	}
	return map[string]bool{"done": done}, err
}

// begun is a sign-in that waits for the person at GitHub.
type begun struct {
	Code string `json:"code"`
	Own  bool   `json:"own"`
}

// begin starts a sign-in in place of an earlier one that nobody finished.
func (t *tools) begin(life context.Context) (any, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.signIn != nil {
		t.signIn.Stop()
		t.signIn = nil
	}
	in, err := github.Begin(life)
	if err != nil {
		return nil, err
	}
	t.signIn = in
	return begun{in.Code, in.Own}, nil
}

func (t *tools) finish(ctx context.Context) (any, error) {
	t.mu.Lock()
	in := t.signIn
	t.mu.Unlock()
	if in == nil {
		return nil, stale
	}
	limited, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	done, err := in.Wait(limited)
	if done || err != nil {
		t.mu.Lock()
		if t.signIn == in {
			t.signIn = nil
		}
		t.mu.Unlock()
	}
	if errors.Is(err, context.Canceled) {
		return nil, context.Canceled
	}
	return map[string]bool{"done": done}, err
}
