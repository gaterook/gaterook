// Package migration contains frozen inputs to the GateRook v2 compatibility checks.
// A connector type match never authorizes access or establishes field compatibility.
package migration

import (
	_ "embed"
	"encoding/csv"
	"encoding/json/v2"
	"strings"
)

//go:embed legacy-v1.json
var legacy []byte

//go:embed connector-map.csv
var matrix string

type Script struct {
	Version  string `json:"version"`
	Script   string `json:"script"`
	Checksum int32  `json:"checksum"`
	SHA256   string `json:"sha256"`
}

type Compatibility struct {
	Source  string            `json:"source"`
	Scripts []Script          `json:"scripts"`
	Schemas map[string]string `json:"schemas"`
	Tables  map[string]string `json:"tables"`
}

func Baseline() Compatibility {
	var c Compatibility
	if err := json.Unmarshal(legacy, &c, json.RejectUnknownMembers(true)); err != nil {
		panic("invalid embedded migration baseline")
	}
	return c
}

type Candidate struct {
	Module, Target, Package, Runtime, Review string
}

func Candidates() map[string]Candidate {
	records, err := csv.NewReader(strings.NewReader(matrix)).ReadAll()
	if err != nil || len(records) != 54 {
		panic("invalid embedded connector matrix")
	}
	out := make(map[string]Candidate)
	for _, row := range records[1:] {
		if len(row) != 7 || row[0] == "" || row[2] == "" || row[5] != "default" || out[row[0]].Target != "" {
			panic("invalid connector candidate")
		}
		out[row[0]] = Candidate{row[1], row[2], row[3], row[4], row[6]}
	}
	return out
}
