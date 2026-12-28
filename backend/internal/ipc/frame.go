// Package ipc frames private, ordered desktop messages. No socket is opened.
package ipc

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"unicode/utf8"
)

const Limit = 1 << 20
const MaxReplyBytes = 780000

// Size is what a value takes of a reply. Markup grows several times there.
func Size(value any) int {
	data, _ := json.Marshal(value)
	return len(data)
}

var Invalid = errors.New("INVALID_INPUT")

// Unfit is one message that cannot go through while the channel itself is in order: a request that
// is none, or an answer that JSON cannot carry. Only this message is lost.
var Unfit = errors.New("the message does not fit")

// Decode refuses duplicate and case-aliased object keys before typed decoding.
func Decode(data []byte, target any) error {
	if len(data) == 0 || len(data) > Limit || !utf8.Valid(data) {
		return Invalid
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var visit func(int) error
	visit = func(depth int) error {
		if depth > 32 {
			return Invalid
		}
		t, e := d.Token()
		if e != nil {
			return Invalid
		}
		if t == json.Delim('{') || t == json.Delim('[') {
			seen := map[string]bool{}
			for d.More() {
				if t == json.Delim('{') {
					key, e := d.Token()
					k, ok := key.(string)
					if e != nil || !ok {
						return Invalid
					}
					lower := string(bytes.ToLower([]byte(k)))
					if seen[lower] {
						return Invalid
					}
					seen[lower] = true
				}
				if visit(depth+1) != nil {
					return Invalid
				}
			}
			if _, e = d.Token(); e != nil {
				return Invalid
			}
		}
		return nil
	}
	if visit(0) != nil {
		return Invalid
	}
	if _, err := d.Token(); err != io.EOF {
		return Invalid
	}
	d = json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(target) != nil {
		return Invalid
	}
	return nil
}
func Read(r io.Reader) ([]byte, error) {
	var n uint32
	if e := binary.Read(r, binary.BigEndian, &n); e != nil {
		return nil, e
	}
	if n == 0 || n > Limit {
		return nil, Invalid
	}
	b := make([]byte, n)
	_, e := io.ReadFull(r, b)
	return b, e
}

type packet struct {
	Data []byte `json:"data"`
	MAC  []byte `json:"mac"`
}
type Channel struct {
	In      io.Reader
	Out     io.Writer
	Key     []byte
	Profile string
	mu      sync.Mutex
	rx, tx  uint64
}

func (c *Channel) sign(side string, sequence uint64, data []byte) []byte {
	h := hmac.New(sha256.New, c.Key)
	fmt.Fprintf(h, "1|%s|%s|%d|", c.Profile, side, sequence)
	h.Write(data)
	return h.Sum(nil)
}

type Request struct {
	ID        string          `json:"id"`
	Method    string          `json:"method"`
	Deadline  int64           `json:"deadline"`
	Operation string          `json:"operation,omitempty"`
	Input     json.RawMessage `json:"input"`
}

// Receive returns the next request. One that comes from the window and cannot be read is Unfit, and
// has at most its ID and its method. After any other error nothing can be read any more.
func (c *Channel) Receive() (Request, error) {
	var r Request
	var p packet
	frame, e := Read(c.In)
	if e != nil {
		return r, e
	}
	c.rx++
	if Decode(frame, &p) != nil || !hmac.Equal(c.sign("main", c.rx, p.Data), p.MAC) {
		return r, Invalid
	}
	if Decode(p.Data, &r) != nil || len(r.Input) < 2 || r.Input[0] != '{' {
		var named struct{ ID, Method string }
		_ = json.Unmarshal(p.Data, &named)
		return Request{ID: named.ID, Method: named.Method}, Unfit
	}
	return r, nil
}

// Send answers a request. After Unfit the window still waits for its answer, and another one can go out.
func (c *Channel) Send(id string, result any, code string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	reply := map[string]any{"id": id}
	if code == "" {
		reply["result"] = result
	} else {
		reply["error"] = code
	}
	data, e := json.Marshal(reply)
	if e != nil {
		return fmt.Errorf("%w: %w", Unfit, e)
	}
	if len(data) > MaxReplyBytes {
		data, _ = json.Marshal(map[string]string{"id": id, "error": "LIMIT"})
	}
	c.tx++
	payload, e := json.Marshal(packet{data, c.sign("core", c.tx, data)})
	if e != nil || len(payload) > Limit {
		return Invalid
	}
	if err := binary.Write(c.Out, binary.BigEndian, uint32(len(payload))); err != nil {
		return err
	}
	_, e = c.Out.Write(payload)
	return e
}
