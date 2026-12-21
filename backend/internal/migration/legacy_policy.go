package migration

import (
	"crypto/sha256"
	"encoding/hex"
	"hash"
	"maps"
	"regexp"
	"slices"

	"github.com/gaterook/gaterook/backend/internal/upgrade"
)

// Source policies can narrow a new owner review. They never carry an
// audience, old client credential, executable definition or bypass grant.
type routeEvidence struct {
	reader   *legacyReader
	proof    upgrade.PolicyProof
	digest   hash.Hash
	verified map[string]bool
}

var builtinTool = regexp.MustCompile("^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$")

func parsePolicyFields(fields rowFields, keys ...string) bool {
	for _, key := range keys {
		if fields[key] == nil {
			continue
		}
		raw, ok := fields[key].(string)
		if !ok {
			return false
		}
		value, ok := decodeLegacy([]byte(raw))
		if !ok {
			return false
		}
		fields[key] = value
	}
	return true
}

func (e *routeEvidence) verify(table string, fields rowFields) bool {
	id, version, mac := splitSignature(fields)
	if id == "" || !e.reader.verify(table, id, version, fields, mac) {
		return false
	}
	// Fixed-size authenticated row tags bind even controls that are too
	// restrictive to reproduce on the unified endpoint.
	e.digest.Write(mac)
	return true
}

func (e *routeEvidence) environment(env string) bool {
	if ok, known := e.verified[env]; known {
		return ok
	}
	if !slices.Contains([]string{"dev", "stage", "prod"}, env) {
		return false
	}
	e.verified[env] = false
	err := e.reader.project("SELECT env AS id,version,mac,inherits,sections FROM policy WHERE env=?", []any{env}, func(f rowFields) error {
		if !parsePolicyFields(f, "sections") || !e.verify("policy", f) {
			return errIntegrity
		}
		settings, ok := f["sections"].(rowFields)
		if !ok {
			return errIntegrity
		}
		if len(settings) > 0 {
			e.proof.Restricted = true
		}
		if f["inherits"] != nil && !e.environment(textField(f, "inherits")) {
			return errIntegrity
		}
		e.verified[env] = true
		return nil
	})
	return err == nil && e.verified[env]
}

func (e *routeEvidence) modes(endpoint, connection string, defs map[string]string, readOnly bool) (map[string]string, error) {
	result := map[string]string{}
	count := 0
	err := e.reader.project(`SELECT id,version,mac,endpoint_id AS endpointId,connection_id AS connectionId,tool_key AS toolKey,
 mode,overrides,ro_confirmation AS roConfirmation,temporary_bypass AS temporaryBypass,reviewed_definition AS reviewedDefinition
 FROM endpoint_tool WHERE endpoint_id=? AND connection_id=? ORDER BY tool_key`, []any{endpoint, connection}, func(f rowFields) error {
		count++
		omitNull(f, "temporaryBypass", "reviewedDefinition")
		if count > 4096 || !parsePolicyFields(f, "overrides", "roConfirmation", "temporaryBypass") || !e.verify("endpoint_tool", f) {
			return errIntegrity
		}
		key, mode := textField(f, "toolKey"), textField(f, "mode")
		if _, ok := defs[key]; !ok {
			return nil
		}
		if _, dup := result[key]; dup {
			return errIntegrity
		}
		if mode == "BYPASS" && !readOnly {
			mode = "APPROVAL"
		}
		if mode != "READ_ONLY" && mode != "APPROVAL" || f["temporaryBypass"] != nil || f["roConfirmation"] != nil ||
			f["reviewedDefinition"] != nil && textField(f, "reviewedDefinition") != defs[key] {
			mode = "OFF"
		}
		if f["overrides"] != nil {
			overrides, ok := f["overrides"].(rowFields)
			if !ok || len(overrides) != 0 {
				mode = "OFF"
			}
		}
		result[key] = mode
		return nil
	})
	return result, err
}

func (e *routeEvidence) route(endpoint, connection, environment string, defs, common map[string]string) error {
	found := false
	err := e.reader.project(`SELECT id,version,mac,slug,env,access,CAST(enabled AS INTEGER) AS enabled,instructions,settings,
 CAST(published AS INTEGER) AS published,CAST(oauth_enabled AS INTEGER) AS oauthEnabled,risk_dismissed AS riskDismissed
 FROM endpoint WHERE id=?`, []any{endpoint}, func(f rowFields) error {
		found = true
		for _, key := range []string{"enabled", "published", "oauthEnabled"} {
			n, ok := f[key].(int64)
			if !ok || n != 0 && n != 1 {
				return errIntegrity
			}
			f[key] = n == 1
		}
		if !parsePolicyFields(f, "settings", "riskDismissed") || !e.verify("endpoint", f) {
			return errIntegrity
		}
		env, access := textField(f, "env"), textField(f, "access")
		if !slices.Contains([]string{"dev", "stage", "prod"}, env) || access != "standard" && access != "read-only" {
			return errIntegrity
		}
		if !boolField(f, "enabled") || (env == "prod") != (environment == "prod") {
			return nil
		}
		if !e.environment(env) {
			return errIntegrity
		}
		settings, ok := f["settings"].(rowFields)
		if !ok {
			return errIntegrity
		}
		for k, v := range settings {
			switch k {
			case "limits":
				if m, ok := v.(rowFields); !ok || len(m) > 0 {
					e.proof.Restricted = true
				}
			case "protocol", "approvalWait":
				// Neither transport versions nor wait times grant access.
			default:
				e.proof.Restricted = true
			}
		}
		readOnly := access == "read-only"
		e.proof.ReadOnly = e.proof.ReadOnly || readOnly
		modes, err := e.modes(endpoint, connection, defs, readOnly)
		if err != nil {
			return err
		}
		for key := range defs {
			mode := modes[key]
			if mode == "" || common[key] == "OFF" {
				mode = "OFF"
			}
			if mode != "OFF" && common[key] == "APPROVAL" {
				mode = "APPROVAL"
			}
			common[key] = mode
		}
		e.proof.EnabledRoutes++
		return nil
	})
	if err != nil || !found {
		return errIntegrity
	}
	return nil
}

func (r *legacyReader) servicePolicy(x *LegacyService, manifest rowFields) (*upgrade.PolicyProof, error) {
	if !x.Enabled || x.Type == "mcp-server" {
		return nil, nil
	}
	tools, ok := manifest["tools"].([]any)
	if !ok || len(tools) > 4096 {
		return nil, nil
	}
	defs := map[string]string{}
	for _, value := range tools {
		d, ok := value.(rowFields)
		if !ok {
			return nil, errIntegrity
		}
		name := textField(d, "name")
		if !builtinTool.MatchString(name) || textField(d, "nature") != "READ" {
			continue
		}
		raw, ok := canonicalLegacy(d)
		if !ok || defs[name] != "" {
			return nil, errIntegrity
		}
		defs[name] = upgrade.Hash(raw)
	}
	e := routeEvidence{reader: r, digest: sha256.New(), verified: map[string]bool{}}
	raw, ok := canonicalLegacy(manifest)
	if !ok {
		return nil, errIntegrity
	}
	stamp := sha256.Sum256(raw)
	e.digest.Write(stamp[:])
	common := map[string]string{}
	seen := map[string]bool{}
	err := r.project(`SELECT id,mac,endpoint_id AS endpointId,connection_id AS connectionId FROM endpoint_connection WHERE connection_id=? ORDER BY endpoint_id`, []any{x.ID}, func(f rowFields) error {
		endpoint := textField(f, "endpointId")
		if endpoint == "" || seen[endpoint] || len(seen) >= 512 || !e.verify("endpoint_connection", f) {
			return errIntegrity
		}
		seen[endpoint] = true
		if !e.environment(x.Env) {
			return errIntegrity
		}
		return e.route(endpoint, x.ID, x.Env, defs, common)
	})
	if err != nil {
		return nil, err
	}
	if len(seen) == 0 {
		return nil, nil
	}
	for _, key := range slices.Sorted(maps.Keys(common)) {
		e.proof.Tools = append(e.proof.Tools, upgrade.PolicyTool{Name: key, Mode: common[key], Definition: defs[key]})
	}
	e.proof.Digest = hex.EncodeToString(e.digest.Sum(nil))
	return &e.proof, nil
}
