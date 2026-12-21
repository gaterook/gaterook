//go:build !unix

package upgrade

import "os"

func PrivateDirectory(string) error { return Denied }

func openProgram(path string) (*os.File, error) { return os.Open(path) }
