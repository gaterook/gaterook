package grai

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// ServesPort reports whether GRAI listens on a port of this computer. A person
// decides on approvals in its page, so an agent must never get access there.
func ServesPort(ctx context.Context, port int) (bool, error) {
	if runtime.GOOS != "darwin" {
		return false, nil // GRAI has no page on other systems.
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-iTCP:"+strconv.Itoa(port), "-sTCP:LISTEN", "-Fpc")
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	out, err := cmd.Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 && len(out) == 0 {
		return false, nil // Nothing listens there.
	}
	if err != nil {
		return false, unavailable
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return false, unavailable
	}
	meta, _ := validMetadata(filepath.Join(home, ".grai", "run"))
	return ownListener(string(out), meta.PID), nil
}

// ownListener reads process IDs and names in the field format of lsof.
func ownListener(list string, daemon int) bool {
	return slices.ContainsFunc(strings.Split(list, "\n"), func(line string) bool {
		name, named := strings.CutPrefix(line, "c")
		return named && strings.EqualFold(name, "grai") || daemon > 1 && line == "p"+strconv.Itoa(daemon)
	})
}
