package ipc

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
)

func TestMalformed(t *testing.T) {
	for _, bad := range []string{`{"id":"x","ID":"x"}`, `{"id":1,"id":2}`, `{"extra":1}`, `{}{}`, strings.Repeat("[", 33) + strings.Repeat("]", 33), "{\"id\":\"\xff\"}"} {
		if Decode([]byte(bad), &Request{}) == nil {
			t.Fatal("accepted malformed input")
		}
	}
	for _, bad := range [][]byte{{0, 0, 0, 0}, {0, 16, 0, 1}, {0, 0, 0, 2, 1}} {
		if _, e := Read(bytes.NewReader(bad)); e == nil {
			t.Fatal("length")
		}
	}
}
func TestOrder(t *testing.T) {
	buf := new(bytes.Buffer)
	c := Channel{Key: make([]byte, 32), In: buf, Profile: "a"}
	data := []byte(`{"id":"op","input":{}}`)
	raw, _ := json.Marshal(packet{data, c.sign("main", 1, data)})
	for i := 0; i < 2; i++ {
		binary.Write(buf, binary.BigEndian, uint32(len(raw)))
		buf.Write(raw)
	}
	if _, e := c.Receive(); e != nil {
		t.Fatal(e)
	}
	if _, e := c.Receive(); e == nil {
		t.Fatal("replay")
	}
}

// One message that cannot go through leaves the channel as it is.
func TestOnlyTheMessageIsLost(t *testing.T) {
	in, out := new(bytes.Buffer), new(bytes.Buffer)
	c := Channel{Key: make([]byte, 32), In: in, Out: out, Profile: "a"}
	sent := uint64(0)
	send := func(data string, key byte) {
		sent++
		from := Channel{Key: append(make([]byte, 31), key), Profile: "a"}
		raw, _ := json.Marshal(packet{[]byte(data), from.sign("main", sent, []byte(data))})
		binary.Write(in, binary.BigEndian, uint32(len(raw)))
		in.Write(raw)
	}
	for _, bad := range []string{`{"id":"op","method":"a.b"}`, `{"id":"op","method":"a.b","input":null}`, `{"id":"op","method":"a.b","input":{"x":1,"X":2}}`, `{"id":"op","method":"a.b","input":{},"more":1}`} {
		send(bad, 0)
		if r, err := c.Receive(); !errors.Is(err, Unfit) || r.ID != "op" || r.Method != "a.b" || r.Input != nil {
			t.Error(bad, r, err)
		}
	}
	send(`{"id":"op","input":{}}`, 0)
	if r, err := c.Receive(); err != nil || r.ID != "op" {
		t.Error("the next one is lost too", r, err)
	}
	// Whoever does not have the key gets nowhere, whatever the message is.
	send(`{"id":"op"}`, 1)
	if r, err := c.Receive(); !errors.Is(err, Invalid) || errors.Is(err, Unfit) || r.ID != "" {
		t.Error("read without the key", r, err)
	}

	if err := c.Send("op", math.NaN(), ""); !errors.Is(err, Unfit) || out.Len() != 0 {
		t.Fatal(err, out.Len())
	}
	if err := c.Send("op", nil, "UNAVAILABLE"); err != nil {
		t.Fatal(err)
	}
	raw, err := Read(out)
	var p packet
	if err != nil || json.Unmarshal(raw, &p) != nil || string(p.Data) != `{"error":"UNAVAILABLE","id":"op"}` || !bytes.Equal(p.MAC, c.sign("core", 1, p.Data)) {
		t.Error("the window cannot check the answer", string(p.Data), err)
	}
}
func FuzzDecode(f *testing.F) {
	f.Add([]byte(`{"id":"abc"}`))
	f.Fuzz(func(t *testing.T, b []byte) { Decode(b, &Request{}) })
}
