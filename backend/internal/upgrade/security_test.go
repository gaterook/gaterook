package upgrade

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReceiptBindsApproval(t *testing.T) {
	a := Approval{Plan: Hash([]byte("fixture")), Operation: "one", Instance: "vault", Count: 3, Fields: 1}
	r := Receipt{Purpose: Services, Plan: a.Plan, Operation: a.Operation, Instance: a.Instance, Inventory: a.Count, Disabled: 1, NeedsAction: 1, AlreadyMapped: 1, Credentials: 1, Renamed: 1}
	if !r.Valid(Services, a) {
		t.Fatal("valid service receipt refused")
	}
	for name, alter := range map[string]func(*Receipt){
		"purpose":     func(x *Receipt) { x.Purpose = History },
		"plan":        func(x *Receipt) { x.Plan = Hash(nil) },
		"operation":   func(x *Receipt) { x.Operation = "other" },
		"instance":    func(x *Receipt) { x.Instance = "other" },
		"inventory":   func(x *Receipt) { x.Inventory++; x.Blocked++ },
		"totals":      func(x *Receipt) { x.Disabled = 0 },
		"negative":    func(x *Receipt) { x.AlreadyMapped = -1; x.Blocked = 2 },
		"overflow":    func(x *Receipt) { x.Disabled = math.MaxInt; x.NeedsAction = math.MaxInt; x.Blocked = 4 },
		"credentials": func(x *Receipt) { x.Credentials++ },
		"renamed":     func(x *Receipt) { x.Renamed = x.Inventory },
	} {
		t.Run(name, func(t *testing.T) {
			x := r
			alter(&x)
			if x.Valid(Services, a) {
				t.Fatal("accepted inconsistent receipt")
			}
		})
	}
	r.Purpose = Trackers
	if r.Valid(Trackers, a) {
		t.Fatal("accepted a renamed tracker")
	}
	r.Renamed = 0
	if !r.Valid(Trackers, a) {
		t.Fatal("valid tracker receipt refused")
	}
	r.Purpose = History
	if r.Valid(History, a) {
		t.Fatal("accepted credentials in history")
	}
	r.Credentials, a.Fields = 0, 0
	if !r.Valid(History, a) {
		t.Fatal("valid history receipt refused")
	}
	for _, change := range []func(*Approval){
		func(x *Approval) { x.Count = 10001 }, func(x *Approval) { x.Fields = -1 }, func(x *Approval) { x.Fields = x.Count*256 + 1 },
		func(x *Approval) { x.Operation = "" }, func(x *Approval) { x.Instance = "../x" }, func(x *Approval) { x.Plan = strings.Repeat("z", 64) },
	} {
		x := a
		change(&x)
		if x.Valid() {
			t.Fatal("accepted malformed approval")
		}
	}
}

func TestBinaryPinsFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "helper")
	program := []byte("program")
	if err := os.WriteFile(path, program, 0500); err != nil {
		t.Fatal(err)
	}
	if got, err := Binary(path); err != nil || got != Hash(program) {
		t.Fatalf("executable digest failed: %v", err)
	}
	before, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	f, err := openProgram(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err = os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, program, 0500); err != nil {
		t.Fatal(err)
	}
	if _, err = binaryDigest(path, before, f); err == nil {
		t.Fatal("directory entry replacement accepted")
	}
	replaced, err := openProgram(path)
	if err != nil {
		t.Fatal(err)
	}
	defer replaced.Close()
	if _, err = binaryDigest(path, before, replaced); err == nil {
		t.Fatal("descriptor replacement accepted")
	}
	if err = os.Symlink(path, path+".link"); err != nil {
		t.Fatal(err)
	}
	if _, err = Binary(path + ".link"); err == nil {
		t.Fatal("symlink accepted")
	}
	if err = os.Chmod(path, 0775); err != nil {
		t.Fatal(err)
	}
	if _, err = Binary(path); err == nil {
		t.Fatal("group-writable program accepted")
	}
}

func TestProductionIdentityRefusesTestProcess(t *testing.T) {
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if TrustedExecution(os.Getpid(), path, Target, History) || TrustedExecution(os.Getpid(), path, Target, Services) ||
		TrustedExecution(os.Getpid(), path, Source, Trackers) || TrustedExecution(0, path, Source, Services) ||
		TrustedExecution(os.Getpid(), path, "other", Services) {
		t.Fatal("unverified process accepted as a production helper")
	}
}
