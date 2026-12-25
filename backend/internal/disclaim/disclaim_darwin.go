//go:build darwin && cgo

// Package disclaim starts programs without the permissions that macOS gave GateRook.
//
// macOS counts everything that an app starts as a part of the app, and also what those
// programs start, even after the app has ended. With the permissions for the use of apps
// each of them could see the screen, type and use any window, without the decision that
// the developer makes for each app. A program of this package answers for itself: macOS
// asks for its permissions under its own name. Commands of agents and the AI apps run in
// a sandbox instead. A program that has one of its own, as GRAI does for its connectors,
// cannot run in another.
package disclaim

/*
#include <spawn.h>
#include <string.h>
#include <unistd.h>

#define NAME "gaterook-disclaim"

// No header has this function, but Chromium and others rely on it.
int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *, int) __attribute__((weak_import));

// A copy of this program with the name above becomes the program that its arguments name.
// It stays the same process, with its pipes, its group and its end. That happens before
// Go starts, while there is only one thread.
static __attribute__((constructor)) void become(int count, char **words, char **variables) {
	if (count < 2 || strcmp(words[0], NAME) != 0) return;
	posix_spawnattr_t how;
	if (responsibility_spawnattrs_setdisclaim && posix_spawnattr_init(&how) == 0 &&
		posix_spawnattr_setflags(&how, POSIX_SPAWN_SETEXEC) == 0 && responsibility_spawnattrs_setdisclaim(&how, 1) == 0)
		posix_spawn(NULL, words[1], NULL, &how, words + 1, variables);
	_exit(127);
}
*/
import "C"

import (
	"context"
	"os"
	"os/exec"
)

// Command prepares a program like exec.CommandContext. One that cannot start ends with
// the exit code 127.
func Command(ctx context.Context, path string, args ...string) *exec.Cmd {
	self, _ := os.Executable()
	cmd := exec.CommandContext(ctx, self, append([]string{path}, args...)...)
	cmd.Args[0] = C.NAME
	return cmd
}
