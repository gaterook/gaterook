// Private, offline receiver for the workspace profile. A live profile key
// must be supplied by native main over an inherited, single-use pipe.
package main

import (
	"context"
	"crypto/rand"
	"github.com/gaterook/gaterook/backend/internal/migration"
	"github.com/gaterook/gaterook/backend/internal/store"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"io"
	"os"
	"time"
)

func run() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if len(os.Args) != 2 {
		return upgrade.Denied
	}
	var purposes []string
	switch os.Args[1] {
	case "all":
		purposes = []string{upgrade.Trackers, upgrade.History}
	case "trackers":
		purposes = []string{upgrade.Trackers}
	case "history":
		purposes = []string{upgrade.History}
	default:
		return upgrade.Denied
	}
	var sessions []*upgrade.Channel
	for i, p := range purposes {
		c, e := upgrade.Open(ctx, upgrade.Target, p, uintptr(3+i*2))
		if e != nil {
			return upgrade.Denied
		}
		defer c.Close()
		if i > 0 && (sessions[0].Home != c.Home || sessions[0].Grant.Rehearsal != c.Grant.Rehearsal) {
			return upgrade.Denied
		}
		sessions = append(sessions, c)
	}
	home := sessions[0].Home
	if upgrade.PrivateDirectory(home) != nil {
		return upgrade.Denied
	}
	var seed struct {
		Profile string
		Key     []byte
	}
	if sessions[0].Grant.Rehearsal {
		if entries, e := os.ReadDir(home); e != nil || len(entries) != 0 {
			return upgrade.Denied
		}
		seed.Profile = rand.Text()
		seed.Key = make([]byte, 32)
		rand.Read(seed.Key)
	} else {
		f := os.NewFile(uintptr(3+len(purposes)*2), "bootstrap")
		if f == nil {
			return upgrade.Denied
		}
		defer f.Close()
		if info, e := f.Stat(); e != nil || info.Mode()&os.ModeNamedPipe == 0 {
			return upgrade.Denied
		}
		if upgrade.Read(io.LimitReader(f, 4096), &seed) != nil || !upgrade.ID.MatchString(seed.Profile) || len(seed.Key) != 32 {
			return upgrade.Denied
		}
	}
	defer clear(seed.Key)
	db, e := store.Open(home, seed.Profile, seed.Key)
	if e != nil {
		return upgrade.Denied
	}
	var failed bool
	for _, c := range sessions {
		if migration.ReceiveLocal(ctx, db, c, seed.Profile) != nil {
			failed = true
		}
	}
	if db.Close() != nil || failed {
		return upgrade.Denied
	}
	return nil
}
func main() {
	if run() != nil {
		os.Exit(1)
	}
}
