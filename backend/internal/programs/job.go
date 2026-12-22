package programs

import "context"

// Job is work that can take longer than one request may wait, such as a download
// or an answer from a person.
type Job struct {
	stop context.CancelFunc
	done chan struct{}
	err  error
}

// Start runs work until it ends, Stop is called or ctx ends.
func Start(ctx context.Context, work func(context.Context) error) *Job {
	ctx, stop := context.WithCancel(ctx)
	j := &Job{stop: stop, done: make(chan struct{})}
	go func() {
		defer close(j.done)
		defer stop()
		j.err = work(ctx)
	}()
	return j
}

// Wait tells whether the work is done, and how it ended. It is false while the
// work goes on when ctx reaches its deadline. A cancelled ctx stops the work.
func (j *Job) Wait(ctx context.Context) (bool, error) {
	select {
	case <-j.done:
		return j.err == nil, j.err
	case <-ctx.Done():
	}
	if ctx.Err() == context.DeadlineExceeded {
		return false, nil
	}
	j.Stop()
	return false, ctx.Err()
}

// Stop ends the work and returns after it has ended.
func (j *Job) Stop() {
	j.stop()
	<-j.done
}
