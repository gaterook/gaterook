package grai

import (
	"net"
	"testing"
)

func TestOwnListener(t *testing.T) {
	for _, list := range []string{"p42\ncgrai\nf12\n", "p7\ncnode\nf3\np42\ncGRAI\nf9\n", "p815\ncrenamed\nf4\n"} {
		if !ownListener(list, 815) {
			t.Fatal("GRAI not recognised", list)
		}
	}
	for _, list := range []string{"", "p42\ncnode\nf12\n", "p8150\ncpython3\nf4\n", "p1\ncmigrai\np2\ncgrai.test\n"} {
		if ownListener(list, 815) || ownListener(list, 0) {
			t.Fatal("another server taken for GRAI", list)
		}
	}
}

func TestServesPortOfAnotherServer(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	if own, err := ServesPort(t.Context(), port); err != nil || own {
		t.Fatal("this test is not GRAI", own, err)
	}
	l.Close()
	if own, err := ServesPort(t.Context(), port); err != nil || own {
		t.Fatal("a free port is nobody's", own, err)
	}
}
