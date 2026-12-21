//go:build !darwin || !cgo

package upgrade

func trustedController() bool { return false }

func TrustedDesktopParent() bool { return false }

func TrustedExecution(int, string, string, string) bool { return false }
