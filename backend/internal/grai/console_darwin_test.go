package grai

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestConsolePeerBinding(t *testing.T) {
	addr := filepath.Join(t.TempDir(), "daemon.sock")
	listener, err := net.Listen("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	conn, err := net.Dial("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	server, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	if consolePeer(conn, os.Getppid()) != nil {
		t.Fatal("accepted an unrelated PID")
	}
	alive := consolePeer(conn, os.Getpid())
	if alive == nil || !alive() {
		t.Fatal("failed to bind same-user peer")
	}
	server.Close()
	if !alive() {
		t.Fatal("lost process identity after EOF")
	}
}
