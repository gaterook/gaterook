package workspace

import (
	"bytes"
	"testing"

	"github.com/gaterook/gaterook/backend/internal/trackers"
)

func TestSnapshotNamesThePersonOfAConnectedAccount(t *testing.T) {
	s := runWorkspace(t)
	read := func() []byte {
		t.Helper()
		snapshot, err := s.Handle(t.Context(), "workspace.snapshot", []byte("{}"))
		if err != nil {
			t.Fatal(err)
		}
		return encodeRun(t, snapshot)
	}
	proposed := proposedTracker()
	if err := s.DB.Put("bindings", 0, []trackers.Binding{proposed}); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(read(), []byte(`"identity"`)) {
		t.Fatal("an account that the person did not confirm named them")
	}
	proposed.Pending, proposed.Address = false, "private@example.org"
	if err := s.DB.Put("bindings", 1, []trackers.Binding{proposed}); err != nil {
		t.Fatal(err)
	}
	data := read()
	if !bytes.Contains(data, []byte(`"identity":{"name":"@demo","workspace":"demo","account":"github.com/demo"}`)) {
		t.Fatal("the connected account did not name the person")
	}
	for _, private := range []string{"fictional-token", "Principal", "private@example.org", "test-proposal"} {
		if bytes.Contains(data, []byte(private)) {
			t.Fatal("the snapshot carries more of the account than its name")
		}
	}
	if err := s.DB.Put("bindings", 2, []trackers.Binding{}); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(read(), []byte(`"identity"`)) {
		t.Fatal("a disconnected account still names the person")
	}
}
