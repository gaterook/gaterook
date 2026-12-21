//go:build !darwin || !cgo

package migration

import (
	"context"
	"github.com/gaterook/gaterook/backend/internal/store"
)

func Launch(context.Context, *store.Store, string, string, Request) error { return unavailable }
