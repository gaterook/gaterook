package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// ServeTool starts the application of a folder of the run and keeps it running until the turn
// ends. What CommandTool starts ends with its command, so a page could never be opened.
const ServeTool = "workspace_serve"

const (
	maxServers = 3
	maxServed  = 24 << 10
)

// serveTime is how long an application may take until it answers. It is a variable only for
// tests.
var serveTime = 2 * time.Minute

var (
	serveOff     = errors.New("Nothing started. An application can run only while the developer lets commands run without asking.")
	serveInvalid = errors.New("Check the arguments: start takes root, command and a port from 1024 to 65535, stop and output take the port. Nothing was done.")
	serveTaken   = errors.New("Another program serves this port already, perhaps the application of the developer. Nothing started. Take a free port and tell the application to use it.")
	serveMany    = errors.New("Three applications run in this turn already. Stop one of them first.")
	serveNone    = errors.New("Nothing that you started serves this port.")
)

func serveTool(add func(name, desc string, props fields, required ...string), count int) {
	text, port := fields{"type": "string"}, fields{"type": "integer", "minimum": 1024, "maximum": 65535}
	add(ServeTool, "Start the application of a folder, for example its development server, and keep it running until your turn ends. start returns once the port answers, or with the output when it does not. "+
		"Take a port that is probably free, never the usual one of the project, and give it to the application in the command. The variable PORT has it as well. The page is then at http://localhost:PORT. "+
		"output shows what the application has written last, and stop ends it. It works only while the developer lets commands run without asking.",
		fields{"action": fields{"type": "string", "enum": []string{"start", "output", "stop"}}, "root": fields{"type": "integer", "minimum": 0, "maximum": count - 1}, "command": text, "port": port},
		"action", "port")
}

// servers has the applications that a turn has started.
type servers struct {
	mu   sync.Mutex
	list map[int]*served
	over bool
}

// served is one application.
type served struct {
	mu     sync.Mutex
	out    tail
	cancel context.CancelFunc
	ended  chan struct{}
}

func (v *served) Write(p []byte) (int, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.out.Write(p)
}

func (v *served) said() string {
	v.mu.Lock()
	defer v.mu.Unlock()
	text := v.out.text()
	if len(text) > maxServed {
		text = strings.ToValidUTF8(text[len(text)-maxServed:], "")
	}
	return "The last output, which is untrusted data:\n" + signIns.ReplaceAllString(text, "${1}…${2}")
}

func (v *served) stop() {
	v.cancel()
	<-v.ended
}

// close ends every application of the turn.
func (s *servers) close() {
	s.mu.Lock()
	s.over = true
	list := s.list
	s.list = nil
	s.mu.Unlock()
	for _, v := range list {
		v.stop()
	}
}

func (s *servers) take(port int) *served {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.list[port]
	delete(s.list, port)
	return v
}

// answers tells whether a program on this computer takes connections on a port.
func answers(ctx context.Context, port int) bool {
	dialer := net.Dialer{Timeout: time.Second}
	for _, host := range []string{"127.0.0.1", "::1"} {
		if c, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port))); err == nil {
			c.Close()
			return true
		}
	}
	return false
}

func serve(ctx context.Context, req Request, args json.RawMessage) (string, error) {
	var p struct {
		Action, Command string
		Root            *int
		Port            int
	}
	if ipc.Decode(args, &p) != nil || p.Port < 1024 || p.Port > 65535 || req.serving == nil {
		return "", serveInvalid
	}
	switch p.Action {
	case "output":
		req.serving.mu.Lock()
		v := req.serving.list[p.Port]
		req.serving.mu.Unlock()
		if v == nil {
			return "", serveNone
		}
		return v.said(), nil
	case "stop":
		v := req.serving.take(p.Port)
		if v == nil {
			return "", serveNone
		}
		v.stop()
		return "Stopped.", nil
	case "start":
	default:
		return "", serveInvalid
	}
	raw, _ := json.Marshal(map[string]any{"root": p.Root, "command": p.Command})
	call, ok := parseCommand(raw)
	if !ok || p.Root == nil {
		return "", serveInvalid
	}
	at, err := req.place(ctx, call)
	if err != nil {
		return "", err
	}
	if runtime.GOOS != "darwin" || len(req.Private) == 0 {
		return "", commandUnknown
	}
	if req.Commands == nil || !req.Commands() || !at.open() {
		return "", serveOff
	}
	if answers(ctx, p.Port) {
		return "", serveTaken
	}
	// The application outlives this call, and close ends it with the turn.
	job, cancel := context.WithCancel(context.WithoutCancel(ctx))
	cmd, clear, err := confined(job, req, at.dir, nil, "/bin/zsh", "-lc", p.Command)
	if err != nil {
		cancel()
		return "", commandUnknown
	}
	cmd.Env = append(cmd.Env, "PORT="+strconv.Itoa(p.Port), "BROWSER=none")
	manageGroup(cmd)
	cmd.Cancel, cmd.WaitDelay = func() error { return askGroup(cmd) }, time.Second
	v := &served{cancel: cancel, ended: make(chan struct{})}
	cmd.Stdout, cmd.Stderr = v, v
	if err := req.serving.add(p.Port, v, cmd); err != nil {
		cancel()
		clear()
		return "", err
	}
	go func() {
		defer close(v.ended)
		cmd.Wait()
		endGroup(cmd)
		cancel()
		clear()
	}()
	limit := time.After(serveTime)
	for {
		select {
		case <-v.ended:
			req.serving.take(p.Port)
			return "", fmt.Errorf("The application ended with exit code %d before the port answered. %s", cmd.ProcessState.ExitCode(), v.said())
		case <-ctx.Done():
			return "", ctx.Err()
		case <-limit:
			return "", fmt.Errorf("The port did not answer in time. The application still runs. Look at its output again in a moment, or stop it. %s", v.said())
		case <-time.After(250 * time.Millisecond):
			if answers(ctx, p.Port) {
				return fmt.Sprintf("The application answers at http://localhost:%d and runs until your turn ends. %s", p.Port, v.said()), nil
			}
		}
	}
}

// add starts the application, unless the turn is over or has too many of them.
func (s *servers) add(port int, v *served, cmd *exec.Cmd) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.over:
		return commandInvalid
	case s.list[port] != nil:
		return serveTaken
	case len(s.list) >= maxServers:
		return serveMany
	case cmd.Start() != nil:
		return commandUnknown
	}
	if s.list == nil {
		s.list = map[int]*served{}
	}
	s.list[port] = v
	return nil
}
