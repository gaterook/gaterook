package migration

import (
	"bytes"
	"context"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/tink-crypto/tink-go/v2/aead"
	"github.com/tink-crypto/tink-go/v2/aead/subtle"
	"github.com/tink-crypto/tink-go/v2/insecurecleartextkeyset"
	"github.com/tink-crypto/tink-go/v2/keyset"
	"github.com/tink-crypto/tink-go/v2/tink"
)

const (
	testConnection    = "0f223344-5566-4788-9100-111213141516"
	testServiceSecret = "11223344-5566-4788-9100-111213141516"
	testTrackerSecret = "21223344-5566-4788-9100-111213141516"
	testTracker       = "tk_123456abcdef"
	testAccount       = "aa_123456abcdef"
	testRun           = "dr_123456abcdef"
	testPointer       = "/sshTunnel/credentials/password"
)

type sourceFixture struct {
	t               *testing.T
	home            string
	db              *sql.DB
	master          tink.AEAD
	handle          *keyset.Handle
	id              int64
	rowKey, fileKey []byte
}

func (f *sourceFixture) seal(id string, version int64, plain []byte) ([]byte, []byte) {
	d, err := keyset.NewHandle(aead.AES256GCMKeyTemplate())
	must(f.t, err)
	c, err := aead.New(d)
	must(f.t, err)
	tag := "/v1\x00" + id + "\x00" + strconv.FormatInt(version, 10)
	ct, err := c.Encrypt(plain, []byte("mcp-gateway/secret"+tag))
	must(f.t, err)
	var wrapped bytes.Buffer
	must(f.t, d.WriteWithAssociatedData(keyset.NewBinaryWriter(&wrapped), f.master, []byte("mcp-gateway/dek"+tag)))
	return ct, wrapped.Bytes()
}

// Independently serialize the synthetic rows. These test inputs use the
// integer-only subset whose lexical ordering matches the Java encoder.
func (f *sourceFixture) sign(table, id string, version int64, fields rowFields) []byte {
	data, err := json.Marshal(rowFields{"t": table, "id": id, "v": version, "f": fields})
	must(f.t, err)
	mac := hmac.New(sha256.New, f.rowKey)
	mac.Write(data)
	return mac.Sum(nil)
}

func (f *sourceFixture) addSecret(id, ownerKind, ownerID, field, plain string) {
	mac := f.sign("secret", id, 0, rowFields{"kind": "LOCAL", "ownerKind": strings.ToUpper(ownerKind), "ownerId": ownerID, "field": field, "currentVersion": 2})
	statement(f.t, f.db, `INSERT INTO secret(id,name,kind,owner_kind,owner_id,field,current_version,created_at,version,mac) VALUES(?1,?1,'local',?2,?3,?4,2,1,2,?5)`, id, ownerKind, ownerID, field, mac)
	ct, dek := f.seal(id, 2, []byte(plain))
	statement(f.t, f.db, `INSERT INTO secret_version(id,secret_id,secret_version,state,ciphertext,wrapped_dek,key_id,enc_format,created_at) VALUES(?1,?1,2,'current',?2,?3,?4,1,1)`, id, ct, dek, f.id)
}

func prepared(t *testing.T) *sourceFixture {
	t.Helper()
	home, db := fixture(t, "132")
	f := &sourceFixture{home: home, db: db, t: t}
	h, err := keyset.NewHandle(aead.AES256GCMKeyTemplate())
	must(t, err)
	f.handle = h
	f.id = int64(h.KeysetInfo().PrimaryKeyId)
	f.master, err = aead.New(h)
	must(t, err)
	f.fileKey = make([]byte, 32)
	root := make([]byte, 32)
	rand.Read(f.fileKey)
	rand.Read(root)
	file, err := subtle.NewAESGCM(f.fileKey)
	must(t, err)
	var encrypted bytes.Buffer
	must(t, h.WriteWithAssociatedData(keyset.NewJSONWriter(&encrypted), file, []byte("mcp-gateway/master.keyset/v1")))
	must(t, os.WriteFile(filepath.Join(home, "master.keyset"), encrypted.Bytes(), 0400))
	must(t, os.WriteFile(filepath.Join(home, "master.keyset.osk"), []byte(`{"format":"gaterook-native-key-v1","account":"synthetic-only"}`), 0600))
	f.rowKey, err = hkdf.Key(sha256.New, root, nil, "row-mac/v1", 32)
	must(t, err)
	ct, dek := f.seal("mac-root", 1, root)
	data, err := json.Marshal(rowFields{"v": 1, "keyId": f.id, "dek": dek, "ct": ct})
	must(t, err)
	statement(t, db, "PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0")
	statement(t, db, `INSERT INTO setting(key,value,version,updated_at) VALUES('secrets.mac-root',?,1,1)`, string(data))
	manifest := `{"id":"mysql"}`
	sum := sha256.Sum256([]byte(manifest))
	digest := hex.EncodeToString(sum[:])
	signature := f.sign("connector_type", "mysql", 2, rowFields{"kind": "BUILT_IN", "implVersion": "1", "manifestSha256": digest, "enabled": true, "pluginId": nil})
	statement(t, db, `INSERT INTO connector_type(id,kind,impl_version,manifest,manifest_sha256,enabled,updated_at,version,mac)
	VALUES('mysql','BUILT_IN','1',?,?,1,1,2,?)`, manifest, digest, signature)
	cfg := rowFields{
		"connection":  rowFields{"host": "db.example.invalid", "port": 3306, "database": "example", "sslMode": "verify-full"},
		"credentials": rowFields{"user": "example"},
		"sshTunnel":   rowFields{"host": "tunnel.example.invalid", "port": 22, "username": "example", "credentials": rowFields{"method": "password", "password": rowFields{"$secret": testServiceSecret}}, "hostKeys": rowFields{"pinned": []any{"fixture-fingerprint"}}},
	}
	config, err := json.Marshal(cfg)
	must(t, err)
	signature = f.sign("connection", testConnection, 3, rowFields{"enabled": false, "name": "synthetic", "type": "mysql", "env": "dev", "config": cfg, "metadata": nil})
	statement(t, db, `INSERT INTO connection(id,name,type,env,config,created_at,updated_at,version,enabled,mac)
	VALUES(?,'synthetic','mysql','dev',?,1,1,3,0,?)`, testConnection, string(config), signature)
	f.addSecret(testServiceSecret, "connection", testConnection, testPointer, "service-only")
	signature = f.sign("tracker_connection", testTracker, 7, rowFields{"kind": "github", "name": "synthetic", "baseUrl": "https://api.github.com", "deployment": "cloud", "login": nil, "accountId": "123", "settings": rowFields{}, "connectedAt": 123456789})
	statement(t, db, `INSERT INTO tracker_connection(id,kind,name,base_url,deployment,account_id,settings,connected_at,version,mac)
	VALUES(?,'github','synthetic','https://api.github.com','cloud','123','{}',123456789,7,?)`, testTracker, signature)
	f.addSecret(testTrackerSecret, "tracker", testTracker, "token", "tracker-only")
	signature = f.sign("agent_account", testAccount, 1, rowFields{"agent": "codex", "name": "example", "folder": nil, "usual": true, "default": false, "createdAt": 123})
	statement(t, db, `INSERT INTO agent_account(id,agent,name,usual,is_default,created_at,version,mac) VALUES(?,'codex','example',1,0,123,1,?)`, testAccount, signature)
	signature = f.sign("development_scope", testTracker+":org/repo", 1, rowFields{"connectionId": testTracker, "scopeKey": "org/repo", "folder": nil, "baseBranch": "main", "defaultAgent": "codex", "defaultAccountId": testAccount})
	statement(t, db, `INSERT INTO development_scope(connection_id,scope_key,base_branch,default_agent,default_account_id,version,mac) VALUES(?,'org/repo','main','codex',?,1,?)`, testTracker, testAccount, signature)
	signature = f.sign("github_issue_workflow", testTracker+"/9223372036854775807", 0, rowFields{"status": "In Review"})
	statement(t, db, `INSERT INTO github_issue_workflow VALUES(?,9223372036854775807,'In Review',?)`, testTracker, signature)
	signature = f.sign("development_run", testRun, 1, rowFields{"connectionId": testTracker, "trackerKind": "github", "issueKey": "org/repo#1", "issueUrl": nil, "scopeKey": nil, "folder": "/fictional", "agent": "codex", "accountId": testAccount, "state": "working", "mode": "ask", "model": nil, "effort": nil, "branch": "test", "baseBranch": "main", "baseSha": nil, "worktree": nil, "sessionId": nil, "endpoints": "[]", "tokenIds": "never-export", "prUrl": nil, "handoff": nil, "createdAt": 123, "endedAt": nil})
	statement(t, db, `INSERT INTO development_run(id,connection_id,tracker_kind,issue_key,folder,agent,account_id,state,mode,branch,base_branch,endpoints,token_ids,last_seq,created_at,updated_at,version,mac)
	VALUES(?,?,'github','org/repo#1','/fictional','codex',?,'working','ask','test','main','[]','never-export',7,123,123,1,?)`, testRun, testTracker, testAccount, signature)
	f.addEvent("a", "text", 7, 1, true, `{"type":"text","text":"The example is ready.","done":true,"internal":"never-export"}`)
	return f
}

func (f *sourceFixture) authorize(ctx context.Context, account string) ([]byte, error) {
	if account != "synthetic-only" {
		f.t.Fatal("wrong authorization reference")
	}
	return bytes.Clone(f.fileKey), nil
}

func TestLegacyTransfer(t *testing.T) {
	f := prepared(t)
	var retained []byte
	var namespace string
	err := withLegacy(t.Context(), f.home, services|trackers|history, f.authorize, func(s *LegacySnapshot) error {
		if len(s.Services) != 1 || len(s.Trackers) != 1 || len(s.Accounts) != 1 || len(s.Scopes) != 1 || len(s.Runs) != 1 || len(s.Workflows) != 1 {
			t.Fatal("incomplete snapshot")
		}
		service := s.Services[0]
		if service.Reason != "" || service.Enabled || string(service.Secrets[testPointer]) != "service-only" || service.SecretVersions[testPointer] != 2 {
			t.Fatal("service", service.Reason)
		}
		if tracker := s.Trackers[0]; tracker.Reason != "" || string(tracker.Token) != "tracker-only" || tracker.TokenVersion != 2 {
			t.Fatal("tracker", tracker.Reason)
		}
		if s.Accounts[0].Name != "example" || s.Scopes[0].DefaultAccountID != testAccount || s.Workflows[0].IssueID != "9223372036854775807" {
			t.Fatal("lost verified metadata", s.Accounts[0].Reason, s.Scopes[0].Reason, s.Workflows[0].Reason)
		}
		if run := s.Runs[0]; run.State != "interrupted" || len(run.Events) != 1 || run.Events[0].Seq != 7 || run.Events[0].Text != "The example is ready." {
			t.Fatal("history", run.Reason)
		}
		if _, err := json.Marshal(s); err == nil {
			t.Fatal("a complete snapshot must not be serializable")
		}
		data, err := json.Marshal(s.Runs)
		must(t, err)
		if bytes.Contains(data, []byte("never-export")) {
			t.Fatal("sensitive history disclosed")
		}
		if p := Inspect(t.Context(), f.home); p.Code != "SOURCE_BUSY" {
			t.Fatal("lock lost during exchange")
		}
		namespace = s.Namespace
		retained = service.Secrets[testPointer]
		return s.Check()
	})
	must(t, err)
	if len(namespace) != 64 || !bytes.Equal(retained, make([]byte, len(retained))) {
		t.Fatal("unscoped snapshot or retained secret")
	}
	for _, channel := range []int{services, trackers, history} {
		must(t, withLegacy(t.Context(), f.home, channel, f.authorize, func(s *LegacySnapshot) error {
			if s.Namespace != namespace || (len(s.Services) > 0) != (channel == services) || (len(s.Trackers) > 0) != (channel == trackers) || (len(s.Runs) > 0) != (channel == history) {
				t.Fatal("recipient isolation")
			}
			return nil
		}))
	}
}

func TestLegacyRefusesUnverifiedKey(t *testing.T) {
	f := prepared(t)
	for _, auth := range []legacyAuthorization{
		func(context.Context, string) ([]byte, error) { return nil, context.Canceled },
		func(context.Context, string) ([]byte, error) { return make([]byte, 32), nil },
	} {
		err := withLegacy(t.Context(), f.home, services, auth, func(*LegacySnapshot) error { t.Fatal("wrong key accepted"); return nil })
		if !errors.Is(err, errLocked) {
			t.Fatal(err)
		}
	}
}

// TestGenerateFixture is a deliberate, opt-in cross-process test. All data,
// including the owner-only clear master, is generated for a new synthetic home.
func TestGenerateFixture(t *testing.T) {
	if os.Getenv("GATEROOK_GENERATE_FIXTURE") != "1" {
		t.Skip("fixture generation is opt-in")
	}
	f := prepared(t)
	must(t, f.db.Close())
	parent := filepath.Join("..", "..", "..", "ai")
	must(t, os.MkdirAll(parent, 0700))
	dir, err := os.MkdirTemp(parent, "synthetic-transfer-")
	must(t, err)
	for _, name := range []string{"gateway.db", "core.lock"} {
		data, err := os.ReadFile(filepath.Join(f.home, name))
		must(t, err)
		must(t, os.WriteFile(filepath.Join(dir, name), data, 0600))
	}
	var data bytes.Buffer
	must(t, insecurecleartextkeyset.Write(f.handle, keyset.NewJSONWriter(&data)))
	must(t, os.WriteFile(filepath.Join(dir, "master.keyset"), data.Bytes(), 0400))
	clear(data.Bytes())
	path, err := filepath.Abs(dir)
	must(t, err)
	must(t, WithLegacy(t.Context(), path, nil, func(s *LegacySnapshot) error { return s.Check() }))
	t.Log("ai/" + filepath.Base(path))
}

// WithLegacy is linked only into the migration test executable. Refuse OS
// references, arbitrary homes, other records or any non-fixture credential.
func WithLegacy(ctx context.Context, home string, fileKey []byte, consume func(*LegacySnapshot) error) error {
	_, file, _, ok := runtime.Caller(0)
	root := filepath.Clean(filepath.Join(filepath.Dir(file), "../../../ai"))
	matches := regexp.MustCompile(`^synthetic-transfer-[0-9]+$`)
	if !ok || !filepath.IsAbs(root) || filepath.Dir(home) != root || !matches.MatchString(filepath.Base(home)) || len(fileKey) != 0 || consume == nil {
		return errLocked
	}
	return withLegacy(ctx, home, services|trackers|history, func(_ context.Context, account string) ([]byte, error) {
		if account != "" {
			return nil, errLocked
		}
		return nil, nil
	}, func(s *LegacySnapshot) error {
		if len(s.Services) != 1 || s.Services[0].ID != testConnection || s.Services[0].Reason != "" || len(s.Services[0].Secrets) != 1 || string(s.Services[0].Secrets[testPointer]) != "service-only" ||
			len(s.Trackers) != 1 || s.Trackers[0].ID != testTracker || s.Trackers[0].Reason != "" || string(s.Trackers[0].Token) != "tracker-only" ||
			len(s.Accounts) != 1 || s.Accounts[0].ID != testAccount || len(s.Runs) != 1 || s.Runs[0].ID != testRun || s.Runs[0].Reason != "" ||
			len(s.Workflows) != 1 || len(s.Scopes) != 1 {
			return errIntegrity
		}
		return consume(s)
	})
}

func (f *sourceFixture) addEvent(id, kind string, seq, position int64, done bool, raw string) {
	sig := f.sign("development_run_item", testRun, seq, rowFields{"item": id, "generation": 0, "position": position, "kind": kind, "payload": raw, "done": done})
	statement(f.t, f.db, `INSERT INTO development_run_item(run_id,item_id,seq,position,kind,payload,final,at,context_generation,context_mac) VALUES(?,?,?,?,?,?,?,1,0,?)`, testRun, id, seq, position, kind, raw, done, sig)
}

func TestLegacyHistoryProjection(t *testing.T) {
	f := prepared(t)
	f.addEvent("user-a", "user", 1, 0, true, `{"type":"user","requestText":"Review the example.","text":"never-export","by":"gaterook","done":true,"attachments":[{"path":"/never-export"}]}`)
	f.addEvent("question:example", "question", 3, 2, true, `{"type":"question","text":"Which variant?","header":"Choose one","choices":["First","Second"],"multiple":false,"state":"answered","answer":"Second","done":true}`)
	f.addEvent("plan", "plan", 4, 3, false, `{"type":"plan","steps":[{"status":"completed","text":"Review the input."},{"text":"Run tests.","status":"in_progress"}],"done":false}`)
	f.addEvent("sensitive", "text", 5, 4, true, `{"type":"text","text":"Authorization: Bearer never-export","done":true}`)
	statement(t, f.db, `INSERT INTO development_run_item(run_id,item_id,seq,position,kind,payload,final,at) VALUES(?,'unsigned',6,5,'text','never-export',1,1)`, testRun)
	must(t, withLegacy(t.Context(), f.home, history, f.authorize, func(s *LegacySnapshot) error {
		if len(s.Services) != 0 || len(s.Trackers) != 0 || len(s.Accounts) != 1 || len(s.Workflows) != 1 || len(s.Scopes) != 1 || len(s.Runs) != 1 {
			t.Fatal("wrong history scope")
		}
		x := s.Runs[0]
		if len(x.Events) != 5 || x.OmittedEvents != 1 || x.Reason != "" {
			t.Fatal("unexpected history projection", x.Reason)
		}
		if x.Events[0].Text != "Review the example." || x.Events[0].Author != "gaterook" || x.Events[2].Answer != "Second" || len(x.Events[2].Choices) != 2 || len(x.Events[3].Steps) != 2 || !x.Events[4].Redacted {
			t.Fatal("typed archive")
		}
		data, err := json.Marshal(x)
		must(t, err)
		if bytes.Contains(data, []byte("never-export")) {
			t.Fatal("private or unsigned payload copied")
		}
		return nil
	}))
	statement(t, f.db, `UPDATE development_run_item SET payload='{}' WHERE item_id='a'`)
	must(t, withLegacy(t.Context(), f.home, history, f.authorize, func(s *LegacySnapshot) error {
		if x := s.Runs[0]; x.Reason != "" || x.TranscriptIssue != "HISTORY_INTEGRITY" || len(x.Events) != 0 || x.OmittedEvents != 6 || x.State != "interrupted" || !x.validTranscript() {
			t.Fatal("accepted edited dialogue")
		}
		return nil
	}))
	statement(t, f.db, `UPDATE development_run SET last_seq=9`)
	must(t, withLegacy(t.Context(), f.home, history, f.authorize, func(s *LegacySnapshot) error {
		if x := s.Runs[0]; x.Reason != "" || x.TranscriptIssue != "HISTORY_SEQUENCE" || len(x.Events) != 0 || x.OmittedEvents != 6 || x.LastSeq != 0 || !x.validTranscript() {
			t.Fatal("accepted unsigned high-water mismatch")
		}
		return nil
	}))
}

func TestLegacyTampering(t *testing.T) {
	cases := []struct{ name, sql string }{
		{"owner", `UPDATE secret SET owner_kind='tracker' WHERE owner_kind='connection'`},
		{"field", `UPDATE secret SET field='/password' WHERE owner_kind='connection'`},
		{"secret MAC", `UPDATE secret SET mac=zeroblob(32) WHERE owner_kind='connection'`},
		{"current version", `UPDATE secret SET current_version=1 WHERE owner_kind='connection'`},
		{"ciphertext", `UPDATE secret_version SET ciphertext=zeroblob(42) WHERE secret_id='` + testServiceSecret + `'`},
		{"swapped envelope", `UPDATE secret_version SET (ciphertext,wrapped_dek)=(SELECT ciphertext,wrapped_dek FROM secret_version WHERE secret_id='` + testTrackerSecret + `') WHERE secret_id='` + testServiceSecret + `'`},
		{"destroyed", `UPDATE secret_version SET destroyed_at=100 WHERE secret_id='` + testServiceSecret + `'`},
		{"previous", `UPDATE secret_version SET state='previous' WHERE secret_id='` + testServiceSecret + `'`},
		{"pending", `INSERT INTO secret_version(id,secret_id,secret_version,state,enc_format,created_at) VALUES('pending','` + testServiceSecret + `',3,'pending',1,123)`},
		{"unconfirmed", `UPDATE secret_version SET unconfirmed_at=100 WHERE secret_id='` + testServiceSecret + `'`},
		{"revoked module", `UPDATE connector_type SET enabled=0`},
		{"manifest", `UPDATE connector_type SET manifest='{}'`},
		{"activation", `UPDATE connection SET enabled=1`},
		{"malformed reference", `UPDATE connection SET config='{"a":1,"a":2}'`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := prepared(t)
			statement(t, f.db, c.sql)
			must(t, withLegacy(t.Context(), f.home, services|trackers, f.authorize, func(s *LegacySnapshot) error {
				x := s.Services[0]
				if x.Reason == "" || x.Name != "" || len(x.Secrets) > 0 || len(x.Config) > 0 || len(x.Metadata) > 0 {
					t.Fatal("disclosed failed service")
				}
				if s.Trackers[0].Reason != "" || string(s.Trackers[0].Token) != "tracker-only" {
					t.Fatal("unrelated tracker lost")
				}
				return nil
			}))
		})
	}
}

func TestLegacyMCPOAuth(t *testing.T) {
	f := prepared(t)
	manifest := `{"id":"mcp-server"}`
	sum := sha256.Sum256([]byte(manifest))
	digest := hex.EncodeToString(sum[:])
	sig := f.sign("connector_type", "mcp-server", 1, rowFields{"kind": "MCP_SERVER", "implVersion": "1", "manifestSha256": digest, "enabled": true, "pluginId": nil})
	statement(t, f.db, `INSERT INTO connector_type(id,kind,impl_version,manifest,manifest_sha256,enabled,updated_at,version,mac)
	VALUES('mcp-server','MCP_SERVER','1',?,?,1,1,1,?)`, manifest, digest, sig)
	const serviceID = "31223344-5566-4788-9100-111213141516"
	const serverID = "41223344-5566-4788-9100-111213141516"
	cfg := rowFields{"url": "https://mcp.example.invalid/mcp/", "toolPrefix": "example_", "transport": "http", "auth": rowFields{"type": "oauth", "clientId": "never-export"}, "headers": []any{rowFields{"name": "never-export"}}}
	data, err := json.Marshal(cfg)
	must(t, err)
	sig = f.sign("connection", serviceID, 0, rowFields{"name": "never-export", "type": "mcp-server", "env": "prod", "config": cfg, "metadata": nil})
	statement(t, f.db, `INSERT INTO connection(id,name,type,env,config,created_at,updated_at,version,enabled,mac)
	VALUES(?,'never-export','mcp-server','prod',?,1,1,0,1,?)`, serviceID, string(data), sig)
	tools := []any{rowFields{"name": "never-export"}}
	data, err = json.Marshal(tools)
	must(t, err)
	sum = sha256.Sum256(data)
	digest = hex.EncodeToString(sum[:])
	sig = f.sign("mcp_server", serverID, 4, rowFields{"connectionId": serviceID, "toolPrefix": "example_", "serverInfo": nil, "protocolVersion": "2025-11-25", "tools": tools, "snapshotSha256": digest, "npmIntegrity": nil, "catalogEntry": nil, "state": "reviewed"})
	statement(t, f.db, `INSERT INTO mcp_server(id,connection_id,tool_prefix,protocol_version,tools_snapshot,snapshot_sha256,reviewed_at,state,version,mac)
	VALUES(?,?,'example_','2025-11-25',?,?,1,'reviewed',4,?)`, serverID, serviceID, string(data), digest, sig)
	must(t, withLegacy(t.Context(), f.home, services, f.authorize, func(s *LegacySnapshot) error {
		if len(s.Services) != 2 {
			t.Fatal("missing service")
		}
		x := s.Services[1]
		if x.Reason != needsSignIn || x.Env != "prod" || x.Enabled || x.Type != "mcp-server" || len(x.Secrets) > 0 || len(x.Metadata) > 0 || !bytes.Contains(x.MCP, []byte(digest)) {
			t.Fatal("MCP binding", x.Reason)
		}
		for _, value := range []string{x.Name, string(x.MCP), string(x.Config)} {
			if strings.Contains(value, "never-export") {
				t.Fatal("non-portable material transferred")
			}
		}
		return nil
	}))
	statement(t, f.db, `UPDATE mcp_server SET tools_snapshot='[]'`)
	must(t, withLegacy(t.Context(), f.home, services, f.authorize, func(s *LegacySnapshot) error {
		x := s.Services[1]
		if x.Reason != dependencyReview || x.Name != "" || len(x.MCP) > 0 || len(x.Config) > 0 {
			t.Fatal("untrusted MCP binding")
		}
		return nil
	}))
	for _, raw := range []string{"https://name@example.invalid/mcp", "https://example.invalid/mcp?key=unsafe", "https://example.invalid/mcp#fragment", "https://example.invalid/private-key/mcp", "http://example.invalid/mcp", "https://127.0.0.1/mcp"} {
		if (&LegacyService{}).mcpSignIn(rowFields{"url": raw}) == needsSignIn {
			t.Fatal("accepted unsafe OAuth address")
		}
	}
}

func TestLegacyTrackerIsolation(t *testing.T) {
	f := prepared(t)
	check := func(reason string) {
		t.Helper()
		must(t, withLegacy(t.Context(), f.home, services|trackers, f.authorize, func(s *LegacySnapshot) error {
			tracker := s.Trackers[0]
			if tracker.Reason != reason || len(tracker.Token) != 0 || tracker.TokenVersion != 0 {
				t.Fatal("wrong tracker rejection", tracker.Reason)
			}
			if s.Services[0].Reason != "" || string(s.Services[0].Secrets[testPointer]) != "service-only" {
				t.Fatal("unrelated service lost")
			}
			return nil
		}))
	}
	statement(t, f.db, `UPDATE tracker_connection SET base_url='https://wrong.invalid'`)
	check(rowIntegrity)
	sig := f.sign("tracker_connection", testTracker, 7, rowFields{"kind": "github", "name": "synthetic", "baseUrl": "https://wrong.invalid", "deployment": "cloud", "login": nil, "accountId": "123", "settings": rowFields{}, "connectedAt": 123456789})
	statement(t, f.db, `UPDATE tracker_connection SET mac=?`, sig)
	check("ORIGIN_REVIEW")
	settings := rowFields{"auth": "oauth", "allowPrivate": false}
	sig = f.sign("tracker_connection", testTracker, 7, rowFields{"kind": "github", "name": "synthetic", "baseUrl": "https://api.github.com", "deployment": "cloud", "login": nil, "accountId": "123", "settings": settings, "connectedAt": 123456789})
	statement(t, f.db, `UPDATE tracker_connection SET base_url='https://api.github.com',settings='{"auth":"oauth","allowPrivate":false}',mac=?`, sig)
	check(needsSignIn)
}

func TestLegacySourceChanged(t *testing.T) {
	f := prepared(t)
	err := withLegacy(t.Context(), f.home, services, f.authorize, func(s *LegacySnapshot) error {
		statement(t, f.db, `UPDATE connection SET enabled=1`)
		if s.Check() == nil {
			t.Fatal("changed WAL accepted")
		}
		return nil
	})
	if err == nil {
		t.Fatal("post-transfer change accepted")
	}
}

func TestLegacyOwnerAndAuthorizationRecheck(t *testing.T) {
	f := prepared(t)
	key := filepath.Join(f.home, "master.keyset.osk")
	deny := func(*LegacySnapshot) error { t.Fatal("unverified snapshot released"); return nil }
	err := withLegacy(t.Context(), f.home, services, func(ctx context.Context, account string) ([]byte, error) {
		must(t, os.Rename(key, key+".old"))
		must(t, os.WriteFile(key, []byte(`{"format":"gaterook-native-key-v1","account":"other"}`), 0600))
		return f.authorize(ctx, account)
	}, deny)
	if err == nil {
		t.Fatal("reference replaced during unlock")
	}
	must(t, os.Remove(key))
	must(t, os.Symlink(key+".old", key))
	unauthorized := func(context.Context, string) ([]byte, error) {
		t.Fatal("untrusted reference passed to OS")
		return nil, nil
	}
	if withLegacy(t.Context(), f.home, services, unauthorized, deny) == nil {
		t.Fatal("linked key reference accepted")
	}
}

func TestLegacyCanonicalInputs(t *testing.T) {
	x, ok := decodeLegacy([]byte(`{"\ue000":true,"\ud800\udc00":"\u000b&<>","a":[1.00,-0,1234567890123456789,0.0000001]}`))
	if !ok {
		t.Fatal("synthetic JSON rejected")
	}
	data, ok := canonicalLegacy(x)
	if !ok || string(data) != "{\"a\":[1,0,1234567890123456789,0.0000001],\"\U00010000\":\"\\u000B&<>\",\"\ue000\":true}" {
		t.Fatal("legacy canonical form")
	}
	for _, input := range []string{`{"x":"a","x":"b"}`, `{"x":"\ud800"}`, `{"x":1}{}`} {
		if _, ok := decodeLegacy([]byte(input)); ok {
			t.Fatal("ambiguous JSON accepted")
		}
	}
	pointers := map[string]string{}
	cfg := rowFields{"headers": []any{rowFields{"a/b~": rowFields{"$secret": testServiceSecret}}}}
	if !secretPointers(cfg, "", pointers) || pointers["/headers/0/a~1b~0"] != testServiceSecret {
		t.Fatal("nested secret pointer")
	}
	if secretPointers(rowFields{"$secret": testServiceSecret, "extra": true}, "/header", pointers) {
		t.Fatal("malformed placeholder accepted")
	}
}

func TestLegacyHeaderVersionIntegrity(t *testing.T) {
	f := prepared(t)
	statement(t, f.db, `UPDATE development_run SET version=version+1`)
	must(t, withLegacy(t.Context(), f.home, history, f.authorize, func(s *LegacySnapshot) error {
		x := s.Runs[0]
		if x.Reason != rowIntegrity || x.TranscriptIssue != "" || x.Agent != "" || len(x.Events) != 0 {
			t.Fatal("unsigned run version accepted")
		}
		return nil
	}))
}
