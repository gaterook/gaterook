//go:build !darwin || !cgo

package grai

func trustedDesktopParent() bool { return false }
func trustedDaemon(int) bool     { return false }
