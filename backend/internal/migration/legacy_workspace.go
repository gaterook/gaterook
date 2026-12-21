package migration

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var (
	legacyTrackerID = regexp.MustCompile(`^tk_[a-z0-9]{12}$`)
	legacyAccountID = regexp.MustCompile(`^aa_[a-z0-9]{12}$`)
	publicTenant    = regexp.MustCompile(`^https://[a-z0-9][a-z0-9-]*\.atlassian\.net$`)
)

// Explicit column projections map nullable fields to the original Java row
// inputs. No unverified data is ever used as a query, file path or command.
func (r *legacyReader) project(query string, args []any, visit func(rowFields) error) error {
	rows, err := r.tx.QueryContext(r.ctx, query, args...)
	if err != nil {
		return errIntegrity
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return errIntegrity
	}
	values := make([]any, len(names))
	dest := make([]any, len(names))
	for i := range names {
		dest[i] = &values[i]
	}
	for n := 0; rows.Next(); n++ {
		if n >= 200000 {
			return errLimit
		}
		if rows.Scan(dest...) != nil {
			return errIntegrity
		}
		fields := rowFields{}
		size := 0
		for i, name := range names {
			v := values[i]
			switch name {
			case "usual", "default", "done", "profilePolicy", "ultraMode", "fastMode", "needsContext":
				if raw, ok := v.(int64); ok {
					if raw != 0 && raw != 1 {
						return errIntegrity
					}
					v = raw == 1
				}
			}
			switch a := v.(type) {
			case string:
				if !utf8.ValidString(a) {
					return errIntegrity
				}
				size += len(a)
			case []byte:
				size += len(a)
			case nil, bool, int64:
			default:
				return errIntegrity
			}
			fields[name] = v
		}
		if size > 8<<20 {
			return errLimit
		}
		if err := visit(fields); err != nil {
			return err
		}
		if r.remaining < 0 {
			return errLimit
		}
	}
	if rows.Err() != nil {
		return errIntegrity
	}
	return nil
}
func textField(f rowFields, name string) string { s, _ := f[name].(string); return s }
func intField(f rowFields, name string) int64   { v, _ := f[name].(int64); return v }
func boolField(f rowFields, name string) bool   { v, _ := f[name].(bool); return v }
func omitNull(f rowFields, names ...string) {
	for _, name := range names {
		if f[name] == nil {
			delete(f, name)
		}
	}
}
func splitSignature(f rowFields) (string, int64, []byte) {
	id, version := textField(f, "id"), intField(f, "version")
	sig, _ := f["mac"].([]byte)
	delete(f, "id")
	delete(f, "version")
	delete(f, "mac")
	return id, version, sig
}

func (r *legacyReader) readTrackers(credentials bool) error {
	return r.project(`SELECT id,version,mac,kind,name,base_url AS baseUrl,deployment,login,account_id AS accountId,settings,CAST(connected_at AS INTEGER) AS connectedAt FROM tracker_connection ORDER BY id`, nil, func(f rowFields) error {
		id, version, sig := splitSignature(f)
		if !legacyTrackerID.MatchString(id) {
			return errIntegrity
		}
		v, ok := decodeLegacy([]byte(textField(f, "settings")))
		f["settings"] = v
		settings, valid := v.(rowFields)
		t := LegacyTracker{ID: id, Version: version, Reason: rowIntegrity}
		if ok && valid && r.verify("tracker_connection", id, version, f, sig) {
			t.Kind = textField(f, "kind")
			if !credentials {
				t.Reason = ""
				r.snapshot.Trackers = append(r.snapshot.Trackers, t)
				return nil
			}
			t.Name = textField(f, "name")
			t.Deployment = textField(f, "deployment")
			t.BaseURL = textField(f, "baseUrl")
			t.AccountID = textField(f, "accountId")
			t.Login = textField(f, "login")
			t.Reason = r.trackerToken(&t, settings)
			if t.Reason == "ORIGIN_REVIEW" {
				t.BaseURL = ""
			}
		}
		r.remaining -= 2048 + len(t.Settings)
		r.snapshot.Trackers = append(r.snapshot.Trackers, t)
		return nil
	})
}

func (r *legacyReader) trackerToken(t *LegacyTracker, settings rowFields) string {
	// Only the public, canonical provider API is eligible for offline
	// migration. A private or custom installation needs an origin review.
	projected := rowFields{}
	for _, name := range []string{"allowPrivate", "cloudId", "auth"} {
		if value, ok := settings[name]; ok {
			projected[name] = value
		}
	}
	t.Settings, _ = json.Marshal(projected)
	u, err := url.Parse(t.BaseURL)
	if err != nil || u.User != nil || u.Scheme != "https" || u.RawQuery != "" || u.Fragment != "" || t.AccountID == "" || t.Deployment != "cloud" || (settings["allowPrivate"] != nil && settings["allowPrivate"] != false) {
		return "ORIGIN_REVIEW"
	}
	switch t.Kind {
	case "github":
		if t.BaseURL != "https://api.github.com" || t.Login != "" {
			return "ORIGIN_REVIEW"
		}
	case "jira":
		if !publicTenant.MatchString(t.BaseURL) {
			return "ORIGIN_REVIEW"
		}
	default:
		return "ORIGIN_REVIEW"
	}
	// Sign-ins are grants for a client, never portable personal tokens.
	if settings["auth"] != nil || settings["cloudId"] != nil {
		return needsSignIn
	}
	if t.Kind == "jira" && !strings.Contains(t.Login, "@") {
		return needsSignIn
	}
	var count int
	var field sql.NullString
	if r.tx.QueryRowContext(r.ctx, `SELECT count(*),min(field) FROM secret WHERE owner_kind='tracker' AND owner_id=?`, t.ID).Scan(&count, &field) != nil {
		return secretIntegrity
	}
	if count == 0 {
		return needsSignIn
	}
	if count != 1 || field.String != "token" {
		return secretIntegrity
	}
	var reason string
	t.Token, t.TokenVersion, reason = r.secret("tracker", t.ID, "token", "")
	if len(t.Token) > 8192 || bytes.ContainsAny(t.Token, "\r\n\x00") {
		clear(t.Token)
		t.Token = nil
		t.TokenVersion = 0
		return secretIntegrity
	}
	return reason
}

func (r *legacyReader) readAccounts() error {
	selection := "NULL AS recentEffort,NULL AS lastUsedAt"
	if r.snapshot.Schema >= 131 {
		selection = "recent_effort AS recentEffort, CAST(last_used_at AS INTEGER) AS lastUsedAt"
	}
	return r.project(`SELECT id,version,mac,agent,name,folder,usual,is_default AS "default", CAST(created_at AS INTEGER) AS createdAt,recent_models AS recentModels,`+selection+` FROM agent_account ORDER BY id`, nil, func(f rowFields) error {
		id, version, sig := splitSignature(f)
		if !legacyAccountID.MatchString(id) {
			return errIntegrity
		}
		omitNull(f, "recentModels", "recentEffort", "lastUsedAt")
		a := LegacyAccount{ID: id, Version: version, Reason: rowIntegrity}
		if r.verify("agent_account", id, version, f, sig) {
			a.Agent = textField(f, "agent")
			a.Name = textField(f, "name")
			a.RecentModels = textField(f, "recentModels")
			a.RecentEffort = textField(f, "recentEffort")
			a.LastUsedAt = intField(f, "lastUsedAt")
			a.Usual = boolField(f, "usual")
			a.Default = boolField(f, "default")
			a.Reason = ""
		}
		// No profile paths, issuer claims, signed_in_as or token files.
		r.remaining -= 512 + len(a.Name) + len(a.RecentModels)
		r.snapshot.Accounts = append(r.snapshot.Accounts, a)
		return nil
	})
}

func (r *legacyReader) readScopes() error {
	trackers := map[string]string{}
	for _, tracker := range r.snapshot.Trackers {
		if tracker.Reason != rowIntegrity {
			trackers[tracker.ID] = tracker.Kind
		}
	}
	rules, delivery := "NULL", "NULL"
	if r.snapshot.Schema >= 122 {
		rules = "rules"
	}
	if r.snapshot.Schema >= 130 {
		delivery = "delivery_workflows"
	}
	err := r.project(`SELECT version,mac,connection_id AS connectionId,scope_key AS scopeKey,folder,base_branch AS baseBranch,default_agent AS defaultAgent,default_account_id AS defaultAccountId,additional_folders AS additionalFolders,`+rules+` AS rules,`+delivery+` AS deliveryWorkflows FROM development_scope ORDER BY connection_id,scope_key`, nil, func(f rowFields) error {
		_, version, sig := splitSignature(f)
		connection, key := textField(f, "connectionId"), textField(f, "scopeKey")
		omitNull(f, "rules", "deliveryWorkflows", "additionalFolders")
		s := LegacyScope{Reason: rowIntegrity}
		if trackers[connection] != "" && r.verify("development_scope", connection+":"+key, version, f, sig) {
			s.ConnectionID = connection
			s.ScopeKey = key
			s.Version = version
			s.Folder = textField(f, "folder")
			s.AdditionalFolders = textField(f, "additionalFolders")
			s.BaseBranch = textField(f, "baseBranch")
			s.DefaultAgent = textField(f, "defaultAgent")
			s.DefaultAccountID = textField(f, "defaultAccountId")
			s.Reason = ""
		}
		r.remaining -= 1024 + len(s.Folder) + len(s.AdditionalFolders)
		r.snapshot.Scopes = append(r.snapshot.Scopes, s)
		return nil
	})
	if err != nil || r.snapshot.Schema < 126 {
		return err
	}
	return r.project(`SELECT connection_id AS connectionId,issue_id AS issueId,status,mac FROM github_issue_workflow ORDER BY connection_id,issue_id`, nil, func(f rowFields) error {
		connection, id, status := textField(f, "connectionId"), intField(f, "issueId"), textField(f, "status")
		sig, _ := f["mac"].([]byte)
		issue := strconv.FormatInt(id, 10)
		w := LegacyWorkflow{Reason: rowIntegrity}
		if trackers[connection] == "github" && id > 0 && (status == "In progress" || status == "In Review") && r.verify("github_issue_workflow", connection+"/"+issue, 0, rowFields{"status": status}, sig) {
			w.ConnectionID, w.IssueID, w.Status, w.Reason = connection, issue, status, ""
		}
		r.remaining -= 128
		r.snapshot.Workflows = append(r.snapshot.Workflows, w)
		return nil
	})
}
