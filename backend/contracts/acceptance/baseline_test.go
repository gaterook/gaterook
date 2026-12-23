// Package acceptance guards the inputs to workspace acceptance. Scenario
// coverage here establishes traceability, never a pass for the application.
package acceptance

import (
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json/v2"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

type design struct {
	Revision string            `json:"revision"`
	Tree     string            `json:"tree"`
	SHA256   map[string]string `json:"sha256"`
}
type manifest struct {
	Application string            `json:"application"`
	Spec        string            `json:"specSHA256"`
	Decisions   string            `json:"decisionsSHA256"`
	Original    design            `json:"original"`
	Current     design            `json:"current"`
	Contracts   map[string]string `json:"contracts"`
	Exports     map[string]string `json:"exports"`
}

func read(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func load(t *testing.T) manifest {
	t.Helper()
	var m manifest
	if err := json.Unmarshal(read(t, "baseline.json"), &m, json.RejectUnknownMembers(true)); err != nil {
		t.Fatal(err)
	}
	return m
}

func verify(t *testing.T, path, want string) {
	t.Helper()
	if got := fmt.Sprintf("%x", sha256.Sum256(read(t, path))); got != want {
		t.Errorf("%s changed: SHA-256 %s, expected %s", filepath.Base(path), got, want)
	}
}

func rows(t *testing.T, path string, n int) [][]string {
	t.Helper()
	records, err := csv.NewReader(bytes.NewReader(read(t, path))).ReadAll()
	if err != nil || len(records) != n+1 {
		t.Fatalf("%s: expected %d data rows, found %d (%v)", path, n, len(records)-1, err)
	}
	return records[1:]
}

func TestFrozenInputs(t *testing.T) {
	m := load(t)
	if len(m.Contracts) != 8 || len(m.Exports) != 125 {
		t.Fatal("incomplete workspace baseline")
	}
	verify(t, "design-cases.csv", "b0140640b2cbd80520a1468eebc0bd9e29735a64db4fc88fec31cf5041383079")
	for name, h := range m.Contracts {
		verify(t, filepath.Join("..", name), h)
	}
	for name, h := range m.Exports {
		verify(t, filepath.Join("../../..", name), h)
	}
}

const approved = "P01 P02 P03 P04 P05 P10 P11 P12 P13 P19"

func TestScope(t *testing.T) {
	choices := map[string]string{}
	var additions []string
	for i, d := range rows(t, "decisions.csv", 21) {
		if d[0] != fmt.Sprintf("P%02d", i+1) || d[1] == "" || d[5] == "" {
			t.Fatal("missing decision", i)
		}
		choices[d[0]] = d[2]
		switch d[2] {
		case "Approved":
			if d[3] == "" || d[4] == "" {
				t.Fatal("missing handoff", d[0])
			}
			additions = append(additions, d[0])
		case "Undecided":
			if d[3] != "" || d[4] != "" {
				t.Fatal("unapproved work", d[0])
			}
		default:
			t.Fatal("unknown decision", d[0])
		}
	}
	if strings.Join(additions, " ") != approved {
		t.Fatal("decision set changed", additions)
	}
	// The columns preserve the original V3, Limited and Deferred counts.
	want := map[string][3]int{"HTTP": {36, 23, 35}, "Task MCP": {0, 2, 15}, "Browser MCP": {0, 0, 29}, "Desktop IPC": {3, 1, 15}}
	counts := map[string][3]int{}
	seen := map[string]bool{}
	for _, r := range rows(t, "scope.csv", 159) {
		key := r[0] + " " + r[2]
		n := counts[r[0]]
		if seen[key] || r[1] != fmt.Sprintf("%02d", n[0]+n[1]+n[2]+1) {
			t.Fatal("duplicate or out of order", key)
		}
		seen[key] = true
		switch r[3] {
		case "V3":
			n[0]++
		case "Limited":
			n[1]++
		case "Deferred":
			n[2]++
		default:
			t.Fatal("unknown original status", key)
		}
		counts[r[0]] = n
		var yes, pending []string
		for _, ref := range strings.Split(r[4], ", ") {
			if strings.HasPrefix(ref, "W") {
				continue
			}
			switch choices[ref] {
			case "Approved":
				yes = append(yes, ref)
			case "Undecided":
				pending = append(pending, ref)
			default:
				t.Fatal("unknown reference", key, ref)
			}
		}
		if strings.Join(yes, " ") != r[7] || strings.Join(pending, " ") != r[8] {
			t.Fatal("incorrect decision overlay", key)
		}
	}
	if !maps.Equal(want, counts) {
		t.Fatalf("surface coverage changed: %v", counts)
	}
}

func TestStudioCases(t *testing.T) {
	original := map[string][]string{}
	for i, r := range rows(t, "design-cases.csv", 101) {
		if r[0] != fmt.Sprintf("D%03d", i+1) {
			t.Fatal("unstable ID", r[0])
		}
		original[r[0]] = r
	}
	extra := 0
	for _, r := range rows(t, "studio-v3.csv", 127) {
		if prev, ok := original[r[0]]; ok {
			if prev[1] != r[1] || prev[2] != r[2] || prev[4] != r[4] {
				t.Fatal("identity changed", r[0])
			}
			delete(original, r[0])
			continue
		}
		extra++
		if r[0] != fmt.Sprintf("S%03d", extra) || r[1] == "" {
			t.Fatal("missing supplemental case", extra)
		}
		for _, id := range strings.Fields(r[1]) {
			if !strings.Contains(" "+approved+" ", " "+id+" ") {
				t.Fatal("unapproved scenario", r[0], id)
			}
		}
	}
	if len(original) != 0 || extra != 26 {
		t.Fatal("missing original or supplemental cases")
	}
}

// External inputs are optional. A clean application clone needs no design
// checkout. A qualification run supplies the two design trees independently.
func TestReferenceBytes(t *testing.T) {
	m := load(t)
	for env, h := range map[string]string{"GATEROOK_SPEC_HTML": m.Spec, "GATEROOK_DECISIONS": m.Decisions} {
		t.Run(env, func(t *testing.T) {
			path := os.Getenv(env)
			if path == "" {
				t.Skip("external source not supplied")
			}
			verify(t, path, h)
		})
	}
	for _, v := range []struct {
		env, file string
		n         int
		d         design
	}{
		{"GATEROOK_ORIGINAL_DESIGN", "design-cases.csv", 101, m.Original},
		{"GATEROOK_V3_DESIGN", "studio-v3.csv", 127, m.Current},
	} {
		t.Run(v.env, func(t *testing.T) {
			dir := os.Getenv(v.env)
			if dir == "" {
				t.Skip("external source not supplied")
			}
			decl := regexp.MustCompile(`^test\('(.+)',`)
			tests := map[string]string{}
			for name, h := range v.d.SHA256 {
				path := filepath.Join(dir, name)
				verify(t, path, h)
				if !strings.HasSuffix(name, ".test.mjs") {
					continue
				}
				for i, line := range strings.Split(string(read(t, path)), "\n") {
					if match := decl.FindStringSubmatch(line); match != nil {
						tests[name+":"+strconv.Itoa(i+1)] = strings.ReplaceAll(match[1], `\'`, "'")
					}
				}
			}
			for _, r := range rows(t, v.file, v.n) {
				key := r[2] + ":" + r[3]
				if tests[key] != r[4] {
					t.Fatalf("%s does not match %s", r[0], key)
				}
				delete(tests, key)
			}
			if len(tests) != 0 {
				t.Fatalf("%d unindexed cases", len(tests))
			}
		})
	}
}
