package migration

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json/v2"
	"hash/crc32"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func statement(t *testing.T, db *sql.DB, sqlText string, args ...any) {
	t.Helper()
	_, err := db.Exec(sqlText, args...)
	must(t, err)
}

func fixture(t *testing.T, version string) (string, *sql.DB) {
	t.Helper()
	home := t.TempDir()
	must(t, os.Chmod(home, 0700))
	must(t, os.WriteFile(filepath.Join(home, "core.lock"), []byte("1234\n"), 0600))
	path := filepath.Join(home, "gateway.db")
	must(t, os.WriteFile(path, nil, 0600))
	db, err := sql.Open("sqlite", path)
	must(t, err)
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	statement(t, db, `PRAGMA foreign_keys=ON;
	CREATE TABLE "flyway_schema_history" (
    "installed_rank" INT NOT NULL PRIMARY KEY,
    "version" VARCHAR(50),
    "description" VARCHAR(200) NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "script" VARCHAR(1000) NOT NULL,
    "checksum" INT,
    "installed_by" VARCHAR(100) NOT NULL,
    "installed_on" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
    "execution_time" INT NOT NULL,
    "success" BOOLEAN NOT NULL
);
CREATE INDEX "flyway_schema_history_s_idx" ON "flyway_schema_history" ("success");`)
	for rank, s := range baseline.Scripts {
		source, err := os.ReadFile(filepath.Join("../../../core/src/main/resources/db/migration", s.Script))
		must(t, err)
		digest := sha256.Sum256(source)
		checksum := int32(crc32.ChecksumIEEE(bytes.ReplaceAll(bytes.ReplaceAll(source, []byte("\r"), nil), []byte("\n"), nil)))
		if hex.EncodeToString(digest[:]) != s.SHA256 || checksum != s.Checksum {
			t.Fatalf("legacy migration changed: %s", s.Script)
		}
		statement(t, db, string(source))
		_, title, _ := strings.Cut(strings.TrimSuffix(s.Script, ".sql"), "__")
		statement(t, db, "INSERT INTO flyway_schema_history(installed_rank,version,description,type,script,checksum,installed_by,execution_time,success) VALUES(?,?,?,'SQL',?,?,'',0,1)", rank+1, s.Version, strings.ReplaceAll(title, "_", " "), s.Script, checksum)
		if s.Version == version {
			break
		}
	}
	return home, db
}

func TestPinnedSources(t *testing.T) {
	if len(baseline.Tables) != 62 || len(baseline.Scripts) != 59 || len(candidates) != 53 {
		t.Fatal("incomplete source coverage")
	}
	for version := range baseline.Schemas {
		t.Run(version, func(t *testing.T) {
			home, db := fixture(t, version)
			if version == "132" {
				rows, err := db.Query("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name!='flyway_schema_history'")
				must(t, err)
				n := 0
				for rows.Next() {
					var name string
					must(t, rows.Scan(&name))
					if baseline.Tables[name] == "" {
						t.Fatal("missing table disposition", name)
					}
					n++
				}
				must(t, rows.Err())
				if n != len(baseline.Tables) {
					t.Fatal(n)
				}
			}
			must(t, db.Close())
			if p := Inspect(t.Context(), home); p.Code != "EXPORTER_REQUIRED" || strconv.Itoa(p.Schema) != version {
				t.Fatal(p)
			}
		})
	}
}

const mixed = `
INSERT INTO connector_type(id,kind,impl_version,manifest,manifest_sha256,enabled,updated_at,version)
 VALUES('postgres','BUILT_IN','1','{}','abc',1,1,1),('custom-1','PLUGIN','1','{}','abc',0,1,1);
INSERT INTO connection(id,name,type,env,config,created_at,updated_at,version,enabled)
 VALUES('c1','db','postgres','prod','service-canary',1,1,1,1), ('c2','queue','custom-1','stage','legacy-canary',1,1,1,0);
INSERT INTO endpoint(id,slug,env,access,enabled,settings,published,oauth_enabled,created_at,updated_at,version)
 VALUES('e1','one','prod','standard',1,'{}',0,0,1,1,1), ('e2','two','prod','read-only',1,'{}',0,0,1,1,1);
INSERT INTO endpoint_connection(id,endpoint_id,connection_id,added_at) VALUES ('r1','e1','c1',1),('r2','e2','c1',1);
INSERT INTO endpoint_tool(id,endpoint_id,tool_key,mode,updated_at,version) VALUES('t1','e1','read','OFF',1,1);
INSERT INTO tracker_connection(id,kind,name,base_url,settings,connected_at,version)
 VALUES('c1','jira','db','https://example.org','tracker-canary',1,1),('c2','github','queue','https://example.org','tracker-canary',1,1);
INSERT INTO agent_account(id,agent,name,usual,is_default,created_at,version) VALUES('a','codex','account-canary',1,1,1,1);
INSERT INTO development_run(id,connection_id,tracker_kind,issue_key,folder,agent,state,mode,branch,base_branch,endpoints,token_ids,last_seq,created_at,updated_at,version)
 VALUES('r','c1','jira','TEST-1','/fictional','codex','working','ask','test','main','[]','history-canary',0,1,1,1);
`

func TestInventory(t *testing.T) {
	for _, wal := range []bool{false, true} {
		t.Run("wal="+strconv.FormatBool(wal), func(t *testing.T) {
			home, db := fixture(t, "132")
			if wal {
				statement(t, db, "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0")
			}
			statement(t, db, mixed)
			if !wal {
				must(t, db.Close())
			}
			snapshot := func() map[string][32]byte {
				values := map[string][32]byte{}
				for _, name := range []string{"core.lock", "gateway.db", "gateway.db-wal"} {
					if !wal && name == "gateway.db-wal" {
						continue
					}
					data, err := os.ReadFile(filepath.Join(home, name))
					must(t, err)
					values[name] = sha256.Sum256(data)
				}
				return values
			}
			before := snapshot()
			for range 2 {
				if Detect(home).Code != "PENDING" {
					t.Fatal("unexpected completion")
				}
				got := Inspect(t.Context(), home)
				want := Preview{Present: true, Code: "EXPORTER_REQUIRED", Schema: 132, Services: 2, Disabled: 1, Unattached: 1, Multiple: 1, UnknownTypes: 1, EndpointTools: 1, Trackers: 2, Accounts: 1, Runs: 1}
				if got != want {
					t.Fatalf("inventory %+v", got)
				}
				data, err := json.Marshal(got)
				must(t, err)
				if bytes.Contains(data, []byte("canary")) {
					t.Fatal("unexpected disclosure")
				}
			}
			for name, digest := range snapshot() {
				if before[name] != digest {
					t.Fatal("source changed", name)
				}
			}
			if !wal {
				files, err := os.ReadDir(home)
				must(t, err)
				if len(files) != 2 {
					t.Fatal("unexpected sidecars", files)
				}
			}
		})
	}
}

func TestInvalidSource(t *testing.T) {
	for name, change := range map[string]string{
		"damaged":    "UPDATE flyway_schema_history SET checksum=checksum+1 WHERE version='86'",
		"missing":    "DELETE FROM flyway_schema_history WHERE version='3'",
		"failed":     "UPDATE flyway_schema_history SET success=0 WHERE version='85'",
		"newer":      "INSERT INTO flyway_schema_history(installed_rank,version,description,type,script,checksum,installed_by,execution_time,success) VALUES (60,'133','change','SQL','V133__change.sql',1,'',0,1)",
		"unexpected": "CREATE TABLE unexpected(x)",
		"changed":    "ALTER TABLE development_run ADD COLUMN unknown TEXT",
		"rotation":   "INSERT INTO master_key_state(id,rotation_target_key_id,version) VALUES(1,1,1)",
	} {
		t.Run(name, func(t *testing.T) {
			home, db := fixture(t, "132")
			statement(t, db, change)
			must(t, db.Close())
			want := "UNSUPPORTED_SCHEMA"
			if name == "rotation" {
				want = "SOURCE_BUSY"
			}
			if p := Inspect(t.Context(), home); p != pending(want) {
				t.Fatal(p)
			}
		})
	}
}

func TestNoSourceOrUnsafePaths(t *testing.T) {
	home := t.TempDir()
	must(t, os.Chmod(home, 0700))
	must(t, os.WriteFile(filepath.Join(home, "example.grbackup"), []byte("opaque"), 0000))
	if p := Inspect(t.Context(), home); p.Present || p.Code != "NONE" {
		t.Fatal(p)
	}
	if runtime.GOOS == "windows" {
		return
	}
	must(t, os.Symlink("example.grbackup", filepath.Join(home, "gateway.db")))
	if p := Inspect(t.Context(), home); p.Code != "TRUST_FAILED" {
		t.Fatal(p)
	}
	home, db := fixture(t, "132")
	must(t, db.Close())
	must(t, os.Symlink("gateway.db", filepath.Join(home, "gateway.db-wal")))
	if p := Inspect(t.Context(), home); p.Code != "TRUST_FAILED" {
		t.Fatal(p)
	}
	must(t, os.WriteFile(filepath.Join(home, ".reset-pending"), nil, 0600))
	if p := Inspect(t.Context(), home); p.Code != "SOURCE_BUSY" {
		t.Fatal(p)
	}
}

func TestWriterConflict(t *testing.T) {
	if dir := os.Getenv("TEST_GATE_ROOK_LOCK_DIR"); dir != "" {
		if p := Inspect(t.Context(), dir); p.Code != "SOURCE_BUSY" {
			t.Fatal(p)
		}
		return
	}
	home, db := fixture(t, "132")
	must(t, db.Close())
	f, err := os.OpenFile(filepath.Join(home, "core.lock"), os.O_WRONLY, 0)
	must(t, err)
	defer f.Close()
	if !tryLock(f) {
		t.Fatal("could not hold lock")
	}
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestWriterConflict$")
	cmd.Env = append(os.Environ(), "TEST_GATE_ROOK_LOCK_DIR="+home)
	if data, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(string(data), err)
	}
}
