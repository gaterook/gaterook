//go:build !darwin

package grai

import "os"

func setupLock(dir string) (*os.File, error) { return nil, notTrusted }
