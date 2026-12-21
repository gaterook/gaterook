//go:build !darwin || !cgo || !legacyexport

package migration

import "context"

// The workspace executable and unsupported platforms never perform an unlock.
func authorizeLegacy(context.Context, string) ([]byte, error) { return nil, errLocked }
