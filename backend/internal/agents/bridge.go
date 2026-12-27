package agents

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gaterook/gaterook/backend/internal/appversion"
	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// This per-turn MCP route carries no GRAI token. Only the selected runner
// receives its random, short-lived path through its private control channel.
type turnBridge struct {
	ctx           context.Context
	req           Request
	files         roots
	address, path string
	// Closed once the app has opened this channel and once it knows the tools.
	opened, listed chan struct{}
	// Subagents call at the same time. A call above the limit waits.
	slots       chan struct{}
	mu          sync.Mutex
	initialized bool
	// What ends each call. A number that was used once is never run again.
	calls map[string]context.CancelFunc
	// Calls that were carried out before the app made them.
	early []earlyCall
}

func startBridge(ctx context.Context, req Request, files roots) (string, int, error) {
	b, port, err := openBridge(ctx, req, files)
	if err != nil {
		return "", 0, err
	}
	return b.endpoint(), port, nil
}
func (b *turnBridge) endpoint() string { return "http://" + b.address + b.path }
func openBridge(ctx context.Context, req Request, files roots) (*turnBridge, int, error) {
	if req.current == nil || ctx.Err() != nil {
		return nil, 0, invalid
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, 0, unavailable
	}
	b := &turnBridge{ctx: ctx, req: req, files: files, address: l.Addr().String(), path: "/mcp/" + rand.Text() + rand.Text(), opened: make(chan struct{}), listed: make(chan struct{}), slots: make(chan struct{}, 16), calls: map[string]context.CancelFunc{}}
	srv := &http.Server{Handler: b, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 8192}
	go srv.Serve(l)
	context.AfterFunc(ctx, func() { srv.Close() })
	return b, l.Addr().(*net.TCPAddr).Port, nil
}

func (b *turnBridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if b.ctx.Err() != nil || r.Host != b.address || r.URL.RequestURI() != b.path || len(r.Header.Values("Origin")) != 0 || r.Header.Get("Authorization") != "" {
		w.WriteHeader(404)
		return
	}
	if r.Method != "POST" {
		w.Header().Set("Allow", "POST")
		w.WriteHeader(405)
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	var q struct {
		JSONRPC, Method string
		ID, Params      json.RawMessage
	}
	if err != nil || ipc.Decode(raw, &q) != nil || q.JSONRPC != "2.0" || q.Method == "" {
		w.WriteHeader(400)
		return
	}
	if len(q.ID) == 0 {
		if !strings.HasPrefix(q.Method, "notifications/") {
			w.WriteHeader(400)
			return
		}
		switch q.Method {
		case "notifications/cancelled":
			b.withdraw(q.Params)
		case "notifications/initialized":
			b.reach(b.opened)
		}
		w.WriteHeader(202)
		return
	}
	key, ok := rpcKey(q.ID)
	if !ok {
		w.WriteHeader(400)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	response := fields{"jsonrpc": "2.0", "id": q.ID}
	failed := func() { response["error"] = fields{"code": -32601, "message": "Unsupported operation"} }
	switch q.Method {
	case "initialize":
		var init struct{ ProtocolVersion string }
		if json.Unmarshal(q.Params, &init) != nil {
			failed()
			break
		}
		if !slices.Contains([]string{"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}, init.ProtocolVersion) {
			init.ProtocolVersion = "2025-11-25"
		}
		b.mu.Lock()
		b.initialized = true
		b.mu.Unlock()
		response["result"] = fields{"protocolVersion": init.ProtocolVersion, "serverInfo": fields{"name": "gaterook", "version": appversion.Version}, "capabilities": fields{"tools": fields{}}}
	case "ping":
		response["result"] = fields{}
	case "tools/list":
		if !b.reach(b.toolsListed()) {
			failed()
			break
		}
		offered := b.req.offered(len(b.files))
		for _, t := range offered {
			delete(t, "type")
		}
		response["result"] = fields{"tools": offered}
	case "tools/call":
		var call struct {
			Name      string
			Arguments json.RawMessage
			Meta      json.RawMessage `json:"_meta"`
		}
		if ipc.Decode(q.Params, &call) != nil {
			failed()
			break
		}

		select {
		case <-b.toolsListed():
		default:
			w.WriteHeader(403)
			return
		}
		ctx, cancel := context.WithCancel(b.ctx)
		defer cancel()
		if !slices.ContainsFunc(b.req.offered(len(b.files)), func(t fields) bool { return t["name"] == call.Name }) || !b.accept(key, cancel) {
			failed()
			break
		}
		stop := context.AfterFunc(r.Context(), cancel)
		defer stop()
		// What an app adds to the call tells which subagent acts. Cursor adds
		// nothing, but announces each call in its session.
		var meta struct {
			Claude      string `json:"claudecode/toolUseId"`
			Copilot     string `json:"com.github.copilot/toolCallId"`
			Antigravity string `json:"antigravity.google/conversation_id"`
		}
		json.Unmarshal(call.Meta, &meta)
		actor := cmp.Or(meta.Claude, meta.Copilot, meta.Antigravity, b.req.team.caller(call.Name, call.Arguments))
		result, invokeErr, found := b.fetch(actor, call.Name, call.Arguments)
		if !found {
			result, invokeErr = b.invoke(ctx, actor, call.Name, call.Arguments)
		}
		if ctx.Err() != nil || !b.req.current() {
			w.WriteHeader(403)
			return
		}
		content := []fields{{"type": "text", "text": result.Text}}
		if result.JPEG != "" {
			content = append(content, fields{"type": "image", "data": result.JPEG, "mimeType": "image/jpeg"})
		}
		// MCP has no live input channel. Keep the tool's own result intact
		// and pass pending notes as separate text blocks to the main agent.
		if b.req.hasThreads() && b.req.team.title(actor) == "" {
			content = b.req.Threads.withNotes(content)
		}
		response["result"] = fields{"isError": invokeErr != nil, "content": content}
	default:
		failed()
	}
	if b.ctx.Err() != nil {
		w.WriteHeader(403)
		return
	}
	json.NewEncoder(w).Encode(response)
}

// invoke runs a tool for one of the agents of the turn.
func (b *turnBridge) invoke(ctx context.Context, actor, tool string, args json.RawMessage) (BrowserResult, error) {
	select {
	case b.slots <- struct{}{}:
		defer func() { <-b.slots }()
	case <-ctx.Done():
	}
	if ctx.Err() != nil || !b.req.current() {
		return BrowserResult{}, accountChanged
	}
	return invokeTool(ctx, b.req.by(actor), b.files, tool, args)
}

// A replacement Antigravity worker must introduce itself and list the tools
// before the first prompt, even if the previous worker already did so.
func (b *turnBridge) resetWorker() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.initialized = false
	b.listed = make(chan struct{})
}

// ready is closed once a prompt can follow. Cursor lists the tools only with it.
func (b *turnBridge) ready(agent string) chan struct{} {
	if agent == "cursor" {
		return b.opened
	}
	return b.toolsListed()
}

func (b *turnBridge) toolsListed() chan struct{} {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.listed
}

// reach closes one of the signals. It is false before the app introduced itself.
func (b *turnBridge) reach(signal chan struct{}) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.initialized {
		return false
	}
	select {
	case <-signal:
	default:
		close(signal)
	}
	return true
}

// accept takes each call number once.
func (b *turnBridge) accept(key string, cancel context.CancelFunc) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.calls[key] != nil || !b.initialized || len(b.calls) >= maxCalls {
		return false
	}
	b.calls[key] = cancel
	return true
}

// withdraw ends a call that nobody waits for any more, such as that of a
// stopped subagent. A question to the person about it goes away with it.
func (b *turnBridge) withdraw(params json.RawMessage) {
	var p struct{ RequestID json.RawMessage }
	if json.Unmarshal(params, &p) != nil {
		return
	}
	if key, ok := rpcKey(p.RequestID); ok {
		b.mu.Lock()
		cancel := b.calls[key]
		b.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	}
}

func rpcKey(id json.RawMessage) (string, bool) {
	if len(id) == 0 || len(id) > 160 {
		return "", false
	}
	if id[0] == '"' {
		var key string
		if json.Unmarshal(id, &key) != nil || key == "" {
			return "", false
		}
		return "s:" + key, true
	}
	n, err := strconv.ParseInt(string(id), 10, 64)
	return "n:" + strconv.FormatInt(n, 10), err == nil
}
