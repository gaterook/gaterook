// gaterook-inspect runs the same local, count-only preview as Settings.
// It never opens a tracker or contacts a service.
package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/gaterook/gaterook/backend/internal/migration"
)

func main() {
	if len(os.Args) != 2 || !filepath.IsAbs(os.Args[1]) {
		os.Exit(2)
	}
	preview := migration.Inspect(context.Background(), os.Args[1])
	if json.NewEncoder(os.Stdout).Encode(preview) != nil || preview.Code != "EXPORTER_REQUIRED" {
		os.Exit(1)
	}
}
