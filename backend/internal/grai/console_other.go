//go:build !darwin

package grai

import "net"

func consolePeer(net.Conn, int) func() bool { return nil }
