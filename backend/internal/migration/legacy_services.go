package migration

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

var legacyUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

const (
	rowIntegrity      = "ROW_INTEGRITY"
	secretIntegrity   = "SECRET_INTEGRITY"
	dependencyReview  = "DEPENDENCY_REVIEW"
	externalReference = "EXTERNAL_REFERENCE"
	needsSignIn       = "SIGN_IN_REQUIRED"
)

func (r *legacyReader) readServices() error {
	rows, err := r.tx.QueryContext(r.ctx, `SELECT id,name,type,env,config,metadata,version,CAST(enabled AS INTEGER),mac FROM connection ORDER BY id`)
	if err != nil {
		return errIntegrity
	}
	defer rows.Close()
	for rows.Next() {
		var x LegacyService
		var cfg, metadata, mac []byte
		var enabled int
		if rows.Scan(&x.ID, &x.Name, &x.Type, &x.Env, &cfg, &metadata, &x.Version, &enabled, &mac) != nil || !legacyUUID.MatchString(x.ID) {
			return errIntegrity
		}
		r.remaining -= len(cfg) + len(metadata) + len(x.Name) + len(x.Type) + 512
		if r.remaining < 0 || len(r.snapshot.Services) >= 10000 {
			return errLimit
		}
		x.Enabled = enabled == 1
		x.Config = cfg
		x.Metadata = metadata
		reason := r.service(&x, mac)
		if enabled != 0 && enabled != 1 {
			reason = rowIntegrity
		}
		if reason == needsSignIn && x.Type == "mcp-server" {
			x.Reason = reason
		} else if reason != "" {
			x.erase()
			x = LegacyService{ID: x.ID, Version: x.Version, Reason: reason}
		}
		r.snapshot.Services = append(r.snapshot.Services, x)
	}
	if rows.Err() != nil {
		return errIntegrity
	}
	return nil
}

func (r *legacyReader) service(x *LegacyService, mac []byte) string {
	config, ok := decodeLegacy(x.Config)
	cfg, isObject := config.(rowFields)
	if !ok || !isObject {
		return rowIntegrity
	}
	var metadata any
	if x.Metadata != nil {
		metadata, ok = decodeLegacy(x.Metadata)
		if !ok {
			return rowIntegrity
		}
		if _, ok := metadata.(rowFields); metadata != nil && !ok {
			return rowIntegrity
		}
	}
	fields := rowFields{"name": x.Name, "type": x.Type, "env": x.Env, "config": cfg, "metadata": metadata}
	if !x.Enabled {
		fields["enabled"] = false
	}
	if !r.verify("connection", x.ID, x.Version, fields, mac) || !slices.Contains([]string{"dev", "stage", "prod"}, x.Env) {
		return rowIntegrity
	}
	if _, ok := candidates[x.Type]; !ok {
		return "UNSUPPORTED_TYPE"
	}
	manifest := r.verifiedType(x.Type)
	if manifest == nil {
		return dependencyReview
	}
	if meta, ok := metadata.(rowFields); ok {
		if _, found := meta["teamCopy"]; found {
			return dependencyReview
		}
		if required, present := meta["setupRequired"]; present && required != false {
			return dependencyReview
		}
	}
	if x.Type == "mcp-server" {
		if cfg["transport"] != "http" {
			return dependencyReview
		}
		x.MCP = r.verifiedMCP(x.ID, textField(cfg, "toolPrefix"))
		if x.MCP == nil {
			return dependencyReview
		}
		if auth, _ := cfg["auth"].(rowFields); auth["type"] == "oauth" {
			return x.mcpSignIn(cfg)
		}
	}
	proof, err := r.servicePolicy(x, manifest)
	if err != nil {
		return dependencyReview
	}
	x.Policy = proof
	placeholders := map[string]string{}
	if !secretPointers(cfg, "", placeholders) {
		return secretIntegrity
	}
	var count int
	if r.tx.QueryRowContext(r.ctx, `SELECT count(*) FROM secret WHERE owner_kind='connection' AND owner_id=?`, x.ID).Scan(&count) != nil || count != len(placeholders) {
		return secretIntegrity
	}
	x.Secrets = map[string][]byte{}
	x.SecretVersions = map[string]int64{}
	for field, id := range placeholders {
		secret, version, reason := r.secret("connection", x.ID, field, id)
		if reason != "" {
			return reason
		}
		x.Secrets[field] = secret
		x.SecretVersions[field] = version
	}
	return ""
}

func (r *legacyReader) verifiedType(id string) rowFields {
	var kind, impl, digest string
	var plugin sql.NullString
	var enabled int
	var version int64
	var manifest, mac []byte
	if r.tx.QueryRowContext(r.ctx, `SELECT kind,impl_version,manifest,manifest_sha256,CAST(enabled AS INTEGER),plugin_id,version,mac FROM connector_type WHERE id=?`, id).Scan(&kind, &impl, &manifest, &digest, &enabled, &plugin, &version, &mac) != nil {
		return nil
	}
	if plugin.Valid || enabled != 1 || kind != "BUILT_IN" && !(kind == "MCP_SERVER" && id == "mcp-server") {
		return nil
	}
	fields := rowFields{"kind": kind, "implVersion": impl, "manifestSha256": digest, "enabled": true, "pluginId": nil}
	if !r.verify("connector_type", id, version, fields, mac) {
		return nil
	}
	value, ok := decodeLegacy(manifest)
	if !ok {
		return nil
	}
	object, ok := value.(rowFields)
	if !ok || object["id"] != id || !verifiedDigest(value, digest) {
		return nil
	}
	return object
}

func verifiedDigest(value any, want string) bool {
	canonical, ok := canonicalLegacy(value)
	if !ok {
		return false
	}
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]) == want
}

// Verify the original reviewed identity and definitions. Do not export tool
// descriptions, installation instructions, process arguments or live grants.
func (r *legacyReader) verifiedMCP(connection, expectedPrefix string) json.RawMessage {
	var id, prefix, state string
	var protocol, digest, integrity, catalog *string
	var version int64
	var info, tools, mac []byte
	if r.tx.QueryRowContext(r.ctx, `SELECT id,tool_prefix,server_info,protocol_version,tools_snapshot,snapshot_sha256,npm_integrity,catalog_entry,state,version,mac FROM mcp_server WHERE connection_id=?`, connection).Scan(&id, &prefix, &info, &protocol, &tools, &digest, &integrity, &catalog, &state, &version, &mac) != nil {
		return nil
	}
	if prefix != expectedPrefix || !mcpPrefix.MatchString(prefix) || state != "reviewed" || protocol == nil || !mcpProtocol.MatchString(*protocol) {
		return nil
	}
	items, ok := decodeLegacy(tools)
	if !ok || digest == nil || !verifiedDigest(items, *digest) {
		return nil
	}
	var server any
	if info != nil {
		server, ok = decodeLegacy(info)
		if !ok {
			return nil
		}
	}
	fields := rowFields{"connectionId": connection, "toolPrefix": prefix, "serverInfo": server, "protocolVersion": optional(protocol), "tools": items, "snapshotSha256": *digest, "npmIntegrity": optional(integrity), "catalogEntry": optional(catalog), "state": state}
	if !r.verify("mcp_server", id, version, fields, mac) {
		return nil
	}
	result, _ := json.Marshal(rowFields{"toolPrefix": prefix, "protocolVersion": protocol, "snapshotSha256": digest, "state": state, "version": version})
	return result
}

var (
	mcpPrefix          = regexp.MustCompile(`^[a-z][a-z0-9]{0,14}_$`)
	mcpProtocol        = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	mcpReadOnlyProject = regexp.MustCompile(`^https://mcp[.]supabase[.]com/mcp[?](?:project_ref=[a-z0-9]{20}&read_only=true|read_only=true&project_ref=[a-z0-9]{20})$`)
	mcpVerbose         = regexp.MustCompile(`^https://(?:mcp[.]netlify[.]com|netlify-mcp[.]netlify[.]app)/mcp[?]verbose=true$`)
	mcpAzure           = regexp.MustCompile(`^https://mcp[.]dev[.]azure[.]com/[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$`)
	mcpHost            = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$`)
	mcpPath            = regexp.MustCompile(`^/(?:api/)?(?:v[0-9]{1,3}/)?(?:mcp|sse)(?:/v[0-9]{1,3})?/?$`)
)

// Client-bound OAuth grants never move. Keep a non-executable, inactive
// description only after authenticating both the service and its reviewed
// server. Never forward arbitrary paths, headers, client IDs or launch data.
func (x *LegacyService) mcpSignIn(cfg rowFields) string {
	raw := textField(cfg, "url")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Host != u.Hostname() || !mcpHost.MatchString(u.Host) ||
		len(u.Host) > 253 || historySensitive.MatchString(u.Host) {
		return dependencyReview
	}
	out := rowFields{"transport": "http", "url": raw, "toolPrefix": textField(cfg, "toolPrefix"), "auth": rowFields{"type": "oauth"}}
	if headers, found := cfg["fixedHeaders"]; found {
		list, ok := headers.([]any)
		if !ok || len(list) > 1 {
			return dependencyReview
		}
		if len(list) == 1 {
			h, ok := list[0].(rowFields)
			if !ok || len(h) != 2 || h["name"] != "X-MCP-Readonly" || h["text"] != "true" {
				return dependencyReview
			}
			out["fixedHeaders"] = list
		}
	}
	switch {
	case u.Host == "mcp.dev.azure.com":
		if !mcpAzure.MatchString(raw) || out["fixedHeaders"] == nil {
			return dependencyReview
		}
	case mcpReadOnlyProject.MatchString(raw), mcpVerbose.MatchString(raw):
	case (u.Host == "knowledge-mcp.global.api.aws" || u.Host == "mcp.vercel.com") && (raw == "https://"+u.Host || raw == "https://"+u.Host+"/"):
	case mcpPath.MatchString(u.Path) && raw == "https://"+u.Host+u.Path:
	default:
		return dependencyReview
	}
	sum := sha256.Sum256([]byte(x.ID))
	x.Name = "mcp-" + hex.EncodeToString(sum[:6])
	x.Enabled = false
	clear(x.Config)
	clear(x.Metadata)
	x.Config, _ = json.Marshal(out)
	x.Metadata = nil
	return needsSignIn
}

// A placeholder is the entire object. Fields are RFC 6901 pointers, so moving
// a nested credential or changing the array index invalidates the binding.
func secretPointers(v any, path string, out map[string]string) bool {
	switch x := v.(type) {
	case rowFields:
		if value, ok := x["$secret"]; ok {
			id, ok := value.(string)
			if !ok || len(x) != 1 || !legacyUUID.MatchString(id) || len(path) == 0 || len(path) > 256 || len(out) >= 512 {
				return false
			}
			out[path] = id
			return true
		}
		for key, child := range x {
			escaped := strings.ReplaceAll(strings.ReplaceAll(key, "~", "~0"), "/", "~1")
			if !secretPointers(child, path+"/"+escaped, out) {
				return false
			}
		}
	case []any:
		for n, child := range x {
			if !secretPointers(child, path+"/"+strconv.Itoa(n), out) {
				return false
			}
		}
	}
	return true
}

// A verified row is necessary but insufficient. Restrict the current value to
// the original owner, exact field, local kind and the one confirmed version.
// Never open a previous, pending, delegated, external or sign-in credential.
func (r *legacyReader) secret(ownerKind, ownerID, field, expectedID string) ([]byte, int64, string) {
	if ownerKind != "connection" && ownerKind != "tracker" || (ownerKind == "tracker" && field != "token") {
		return nil, 0, secretIntegrity
	}
	var id, kind string
	var version *int64
	var signature []byte
	var independent bool
	if r.tx.QueryRowContext(r.ctx, `SELECT id,kind,current_version,mac,ref_uri IS NULL AND store_id IS NULL FROM secret WHERE owner_kind=? AND owner_id=? AND field=?`, ownerKind, ownerID, field).Scan(&id, &kind, &version, &signature, &independent) != nil ||
		!legacyUUID.MatchString(id) || (ownerKind == "connection" && id != expectedID) {
		return nil, 0, secretIntegrity
	}
	if kind == "reference" || kind == "dynamic" {
		return nil, 0, externalReference
	}
	if kind != "local" || !independent || version == nil || *version < 1 {
		return nil, 0, secretIntegrity
	}
	fields := rowFields{"kind": "LOCAL", "ownerKind": strings.ToUpper(ownerKind), "ownerId": ownerID, "field": field, "currentVersion": *version}
	if !r.verify("secret", id, 0, fields, signature) {
		return nil, 0, secretIntegrity
	}
	var ciphertext, wrapped []byte
	if r.tx.QueryRowContext(r.ctx, `SELECT ciphertext,wrapped_dek FROM secret_version
	WHERE secret_id=?1 AND secret_version=?2 AND state='current' AND enc_format=1 AND key_id=?3
	AND ref_uri IS NULL AND destroyed_at IS NULL AND unconfirmed_at IS NULL
	AND length(ciphertext) BETWEEN 1 AND 4194304 AND length(wrapped_dek) BETWEEN 1 AND 16384
	AND NOT EXISTS (SELECT 1 FROM secret_version WHERE secret_id=?1 AND
		(state='pending' OR (state='current' AND secret_version!=?2) OR unconfirmed_at IS NOT NULL))
	AND NOT EXISTS (SELECT 1 FROM secret_lease WHERE secret_id=?1)`, id, *version, r.keyID).Scan(&ciphertext, &wrapped) != nil {
		return nil, 0, secretIntegrity
	}
	value, err := r.open(id, *version, ciphertext, wrapped)
	r.remaining -= len(value)
	if err != nil || len(value) == 0 || !utf8.Valid(value) || r.remaining < 0 {
		clear(value)
		return nil, 0, secretIntegrity
	}
	return value, *version, ""
}

func optional[T any](x *T) any {
	if x == nil {
		return nil
	}
	return *x
}
