package ipc

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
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
func FuzzDecode(f *testing.F) {
	f.Add([]byte(`{"id":"abc"}`))
	f.Fuzz(func(t *testing.T, b []byte) { Decode(b, &Request{}) })
}
