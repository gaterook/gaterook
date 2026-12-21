package grai

import (
	"net"
	"os"

	"golang.org/x/sys/unix"
)

func consolePeer(conn net.Conn, expected int) func() bool {
	socket, ok := conn.(*net.UnixConn)
	if !ok || expected <= 1 {
		return nil
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return nil
	}
	// Bind the process lifetime as well as its PID. A user may leave the
	// developer confirmation open while an old daemon exits.
	process, err := unix.SysctlKinfoProc("kern.proc.pid", expected)
	if err != nil || process.Proc.P_starttime.Sec == 0 {
		return nil
	}
	var valid bool
	err = raw.Control(func(fd uintptr) {
		user, e := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		pid, p := unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
		valid = e == nil && p == nil && int(user.Uid) == os.Geteuid() && pid == expected
	})
	if err != nil || !valid {
		return nil
	}
	return func() bool {
		live, err := unix.SysctlKinfoProc("kern.proc.pid", expected)
		return err == nil && live.Proc.P_starttime == process.Proc.P_starttime &&
			int(live.Eproc.Ucred.Uid) == os.Geteuid()
	}
}
