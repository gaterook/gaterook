package github

import (
	"bufio"
	"context"
	"os"
	"regexp"
	"time"

	"github.com/gaterook/gaterook/backend/internal/programs"
)

// The program says "First copy your one-time code: AB12-CD34", or "One-time code
// (AB12-CD34) copied to clipboard". The person can have any version of it.
var oneTime = regexp.MustCompile(`(?i:code)\b.*?\b([A-Z0-9]{4}-[A-Z0-9]{4})\b`)

// SignIn is a sign-in of the GitHub CLI that waits for a person.
type SignIn struct {
	*programs.Job
	// Code is what GitHub asks for at github.com/login/device. It is of no use
	// without the person's approval there.
	Code string
	// Own is true for GateRook's own copy, which keeps the sign-in to itself.
	Own bool
}

// Begin starts a sign-in with the copy that GateRook uses first. GitHub ends it
// after fifteen minutes, and so does the end of ctx.
func Begin(ctx context.Context) (*SignIn, error) {
	p, err := programs.First(ctx, "gh")
	if err != nil {
		return nil, err
	}
	if p.Own && os.MkdirAll(programs.Account(), 0700) != nil {
		return nil, unavailable
	}
	code := make(chan string, 1)
	job := programs.Start(ctx, func(ctx context.Context) error {
		defer close(code)
		limited, cancel := context.WithTimeout(ctx, 15*time.Minute)
		defer cancel()
		// Without a terminal it prints the code and does not open a browser.
		args := []string{"auth", "login", "--hostname", "github.com", "--web", "--skip-ssh-key"}
		if p.Since(2, 101) {
			// It would replace what the person has on the clipboard. The window
			// that shows the code copies it, when the person says so.
			args = append(args, "--clipboard=false")
		}
		cmd := command(limited, p, args...)
		said, err := cmd.StderrPipe()
		if err != nil || cmd.Start() != nil {
			return unavailable
		}
		lines := bufio.NewScanner(said)
		for lines.Scan() {
			if m := oneTime.FindStringSubmatch(lines.Text()); m != nil {
				select {
				case code <- m[1]:
				default:
				}
			}
		}
		if err = cmd.Wait(); ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return unavailable
		}
		return nil
	})
	select {
	case text, ok := <-code:
		if ok {
			return &SignIn{job, text, p.Own}, nil
		}
	case <-time.After(30 * time.Second):
	}
	job.Stop()
	return nil, unavailable
}
