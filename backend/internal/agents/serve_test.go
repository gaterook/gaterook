package agents

import (
	"encoding/json"
	"net"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// freePort is one that no program serves at this moment.
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func TestAnApplicationRunsUntilItsTurnEnds(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only")
	}
	defer func(d time.Duration) { serveTime = d }(serveTime)
	on := true
	var steps []Step
	req := Request{Directories: []string{temp(t)}, Private: []string{temp(t)}, Commands: func() bool { return on }, serving: new(servers), did: func(s Step) { steps = append(steps, s) }}
	defer req.serving.close()
	call := func(args fields) (string, error) {
		raw, _ := json.Marshal(args)
		result, err := invokeTool(t.Context(), req, nil, ServeTool, raw)
		return result.Text, err
	}
	start := func(port int, command string) (string, error) {
		return call(fields{"action": "start", "root": 0, "command": command, "port": port})
	}
	port := freePort(t)
	const serves = "echo from $PWD; exec /usr/bin/nc -lk 127.0.0.1 $PORT"
	for name, args := range map[string]fields{
		"a port of the system":   {"action": "start", "root": 0, "command": serves, "port": 80},
		"no root":                {"action": "start", "command": serves, "port": port},
		"another root":           {"action": "start", "root": 1, "command": serves, "port": port},
		"no command":             {"action": "start", "root": 0, "port": port},
		"an unknown action":      {"action": "restart", "root": 0, "command": serves, "port": port},
		"output of nothing":      {"action": "output", "port": port},
		"a stop without a start": {"action": "stop", "port": port},
	} {
		if text, err := call(args); err == nil {
			t.Error(name, text)
		}
	}
	on = false
	if text, err := start(port, serves); err == nil {
		t.Fatal("started without the right to run commands", text)
	}
	if on = true; answers(t.Context(), port) {
		t.Fatal("something runs already")
	}
	text, err := start(port, serves)
	if err != nil || !strings.Contains(text, "http://localhost:") || !strings.Contains(text, "from "+req.Directories[0]) {
		t.Fatal(text, err)
	}
	if len(steps) != 1 || steps[0].Kind != "ran" || !strings.HasPrefix(steps[0].Name, "echo from") {
		t.Error(steps)
	}
	if text, err := start(port, serves); err == nil {
		t.Error("took a port that is served", text)
	}
	// One that ends says why, and one that never answers goes on.
	other := freePort(t)
	if _, err := start(other, "echo no config; exit 7"); err == nil || !strings.Contains(err.Error(), "code 7") || !strings.Contains(err.Error(), "no config") {
		t.Error(err)
	}
	serveTime = 300 * time.Millisecond
	if _, err := start(other, "echo slow; exec sleep 60"); err == nil || !strings.Contains(err.Error(), "still runs") {
		t.Error(err)
	}
	if text, err := call(fields{"action": "output", "port": other}); err != nil || !strings.Contains(text, "slow") {
		t.Error(text, err)
	}
	if text, err := call(fields{"action": "stop", "port": other}); err != nil || text != "Stopped." {
		t.Error(text, err)
	}
	// The end of the turn ends the rest, and nothing starts after it.
	req.serving.close()
	if answers(t.Context(), port) {
		t.Error("it outlived its turn")
	}
	if text, err := start(port, serves); err == nil {
		t.Error("started after the turn", text)
	}
}

func TestServingIsOfferedWithCommands(t *testing.T) {
	has := func(req Request, folders int) bool {
		return slices.ContainsFunc(req.offered(folders), func(f fields) bool { return f["name"] == ServeTool })
	}
	commands := func() bool { return false }
	if !has(Request{Commands: commands}, 1) || has(Request{Commands: commands}, 0) || has(Request{}, 1) {
		t.Fatal("wrong offer")
	}
}
