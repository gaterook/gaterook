//go:build !darwin || !cgo

package grai

func trustedDesktopParent() bool     { return false }
func trustedDaemon(int, string) bool { return false }
