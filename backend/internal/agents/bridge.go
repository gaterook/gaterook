package agents

import (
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
	mu            sync.Mutex
	initialized   bool
	listed        chan struct{}
	calls         map[string]bool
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
	b := &turnBridge{ctx: ctx, req: req, files: files, address: l.Addr().String(), path: "/mcp/" + rand.Text() + rand.Text(), listed: make(chan struct{}), calls: map[string]bool{}}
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
		w.WriteHeader(202)
		return
	}
	key, ok := rpcKey(q.ID)
	if !ok {
		w.WriteHeader(400)
		return
	}
	if !b.mu.TryLock() {
		w.WriteHeader(429)
		return
	}
	defer b.mu.Unlock()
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
		b.initialized = true
		response["result"] = fields{"protocolVersion": init.ProtocolVersion, "serverInfo": fields{"name": "gaterook", "version": appversion.Version}, "capabilities": fields{"tools": fields{}}}
	case "ping":
		response["result"] = fields{}
	case "tools/list":
		if !b.initialized {
			failed()
			break
		}
		offered := b.req.offered(len(b.files))
		for _, t := range offered {
			delete(t, "type")
		}
		response["result"] = fields{"tools": offered}
		select {
		case <-b.listed:
		default:
			close(b.listed)
		}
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
		case <-b.listed:
		default:
			w.WriteHeader(403)
			return
		}
		if !b.initialized || len(b.calls) >= 4096 || b.calls[key] || !slices.ContainsFunc(b.req.offered(len(b.files)), func(t fields) bool { return t["name"] == call.Name }) {
			failed()
			break
		}
		if !b.req.current() {
			w.WriteHeader(403)
			return
		}
		b.calls[key] = true
		ctx, cancel := context.WithCancel(b.ctx)
		stop := context.AfterFunc(r.Context(), cancel)
		defer stop()
		defer cancel()
		result, invokeErr := invokeTool(ctx, b.req, b.files, call.Name, call.Arguments)
		if ctx.Err() != nil || !b.req.current() {
			w.WriteHeader(403)
			return
		}
		content := []fields{{"type": "text", "text": result.Text}}
		if result.JPEG != "" {
			content = append(content, fields{"type": "image", "data": result.JPEG, "mimeType": "image/jpeg"})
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
