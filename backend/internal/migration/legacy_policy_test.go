package migration

import (
	"encoding/json"
	"github.com/gaterook/gaterook/backend/internal/upgrade"
	"testing"
)

func routeFixture(f *sourceFixture, id, access, mode string, enabled bool) {
	t := f.t
	ep := rowFields{"slug": id, "env": "dev", "access": access, "enabled": enabled, "instructions": nil, "settings": rowFields{"limits": rowFields{}}, "published": false, "oauthEnabled": false, "riskDismissed": nil}
	statement(t, f.db, `INSERT INTO endpoint(id,slug,env,access,enabled,settings,published,oauth_enabled,created_at,updated_at,mac,version) VALUES(?1,?1,'dev',?2,?3,'{"limits":{}}',0,0,1,1,?4,1)`, id, access, enabled, f.sign("endpoint", id, 1, ep))
	link := rowFields{"endpointId": id, "connectionId": testConnection}
	statement(t, f.db, `INSERT INTO endpoint_connection(id,endpoint_id,connection_id,added_at,mac) VALUES(?1,?1,?2,1,?3)`, id, testConnection, f.sign("endpoint_connection", id, 0, link))
	if mode == "" {
		return
	}
	tool := rowFields{"endpointId": id, "connectionId": testConnection, "toolKey": "list_tables", "mode": mode, "overrides": nil, "roConfirmation": nil}
	statement(t, f.db, `INSERT INTO endpoint_tool(id,endpoint_id,connection_id,tool_key,mode,updated_at,version,mac) VALUES(?1,?1,?2,'list_tables',?3,1,2,?4)`, id, testConnection, mode, f.sign("endpoint_tool", id, 2, tool))
}

func TestVerifiedRoutesIntersectAndDetectTampering(t *testing.T) {
	f := prepared(t)
	policy := func(env string, parent any, sections rowFields) {
		fields := rowFields{"inherits": parent, "sections": sections}
		raw, err := json.Marshal(sections)
		must(t, err)
		statement(t, f.db, "INSERT OR REPLACE INTO policy(env,inherits,sections,mac,version,updated_at) VALUES(?,?,?,?,1,1)", env, parent, string(raw), f.sign("policy", env, 1, fields))
	}
	policy("dev", nil, rowFields{})
	routeFixture(f, "first", "standard", "READ_ONLY", true)
	routeFixture(f, "second", "read-only", "APPROVAL", true)
	routeFixture(f, "third", "standard", "OFF", false)
	tool := rowFields{"name": "list_tables", "nature": "READ"}
	def, ok := canonicalLegacy(tool)
	if !ok {
		t.Fatal("definition")
	}
	manifest := rowFields{"tools": []any{tool, rowFields{"name": "drop", "nature": "MUTATION"}}}
	read := func() (*upgrade.PolicyProof, error) {
		tx, err := f.db.BeginTx(t.Context(), nil)
		must(t, err)
		defer tx.Rollback()
		r := &legacyReader{ctx: t.Context(), tx: tx, rowKey: f.rowKey, remaining: 8 << 20}
		return r.servicePolicy(&LegacyService{Enabled: true, Type: "mysql", Env: "dev", ID: testConnection}, manifest)
	}
	p, err := read()
	must(t, err)
	if p == nil || !p.ReadOnly || p.Restricted || p.EnabledRoutes != 2 || len(p.Tools) != 1 || p.Tools[0].Mode != "APPROVAL" || p.Tools[0].Definition != upgrade.Hash(def) {
		t.Fatal(p)
	}
	policy("dev", "stage", rowFields{})
	policy("stage", nil, rowFields{"sql": rowFields{"limit": 1}})
	q, err := read()
	must(t, err)
	if !q.Restricted || q.Digest == p.Digest {
		t.Fatal("ignored inherited limits")
	}
	policy("stage", "dev", rowFields{})
	if _, err = read(); err == nil {
		t.Fatal("cycle accepted")
	}
	policy("dev", nil, rowFields{})
	routeFixture(f, "missing", "standard", "", true)
	p, err = read()
	must(t, err)
	if p.Tools[0].Mode != "OFF" {
		t.Fatal("missing tool widened permissions")
	}
	statement(t, f.db, "UPDATE endpoint_tool SET mode='OFF' WHERE id='first'")
	if _, err = read(); err == nil {
		t.Fatal("modified tool accepted")
	}
	statement(t, f.db, "UPDATE endpoint_tool SET mode='READ_ONLY' WHERE id='first'")
	statement(t, f.db, "UPDATE endpoint SET enabled=0 WHERE id='first'")
	if _, err = read(); err == nil {
		t.Fatal("modified endpoint accepted")
	}
	statement(t, f.db, "UPDATE endpoint SET enabled=1 WHERE id='first'")
	statement(t, f.db, "UPDATE endpoint_connection SET mac=NULL WHERE id='third'")
	if _, err = read(); err == nil {
		t.Fatal("unverified link accepted")
	}
}

func TestOAuthRetainsOnlyReviewedServiceSelectors(t *testing.T) {
	headers := []any{rowFields{"name": "X-MCP-Readonly", "text": "true"}}
	const project = "https://mcp.supabase.com/mcp?project_ref=abcdefghijabcdefghij&read_only=true"
	const org = "https://mcp.dev.azure.com/example"
	for _, raw := range []string{project, org, "https://mcp.netlify.com/mcp?verbose=true", "https://mcp.vercel.com/", "https://knowledge-mcp.global.api.aws"} {
		cfg := rowFields{"url": raw, "auth": rowFields{"clientId": "discard-this"}}
		if raw == org {
			cfg["fixedHeaders"] = headers
		}
		var record LegacyService
		if record.mcpSignIn(cfg) != needsSignIn || record.Enabled {
			t.Fatal("lost reviewed selector")
		}
		var out rowFields
		must(t, json.Unmarshal(record.Config, &out))
		if out["url"] != raw || (out["fixedHeaders"] != nil) != (raw == org) || len(out["auth"].(map[string]any)) != 1 {
			t.Fatal("changed selector or retained OAuth identity")
		}
	}
	for _, cfg := range []rowFields{{"url": project + "&token=hidden"}, {"url": org}, {"url": org, "fixedHeaders": []any{rowFields{"name": "X-MCP-Readonly", "text": "false"}}}, {"url": org + "/extra", "fixedHeaders": headers}, {"url": "https://mcp.example.invalid/mcp", "fixedHeaders": []any{rowFields{"name": "Authorization", "text": "secret"}}}} {
		if (&LegacyService{}).mcpSignIn(cfg) == needsSignIn {
			t.Fatal("unsafe selector retained")
		}
	}
}
