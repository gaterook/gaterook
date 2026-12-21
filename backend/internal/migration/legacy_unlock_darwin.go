//go:build darwin && cgo && legacyexport

package migration

/*
#cgo LDFLAGS: -framework Foundation -framework Security -framework LocalAuthentication
#include <stdlib.h>
int grLegacyAuthorize(const char *account, unsigned char *destination);
*/
import "C"

import (
	"context"
	"unsafe"
)

// This entry point is linked only into the separately built transition reader.
func authorizeLegacy(ctx context.Context, account string) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, errLocked
	}
	name := C.CString(account)
	defer C.free(unsafe.Pointer(name))
	key := make([]byte, 32)
	if C.grLegacyAuthorize(name, (*C.uchar)(unsafe.Pointer(&key[0]))) != 1 || ctx.Err() != nil {
		clear(key)
		return nil, errLocked
	}
	if account == "" {
		return nil, nil
	}
	return key, nil
}
