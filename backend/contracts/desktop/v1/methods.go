package v1

import (
	_ "embed"
	"encoding/json"
)

//go:embed methods.json
var raw []byte
var Methods = func() map[string]string {
	var v map[string]string
	if err := json.Unmarshal(raw, &v); err != nil {
		panic(err)
	}
	return v
}()
