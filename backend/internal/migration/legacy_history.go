package migration

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

var legacyRunID = regexp.MustCompile(`^dr_[a-z0-9]{12}$`)

// Original integrity is checked over the exact persisted fields. Only an
// inert execution index and sanitized, verified dialogue can leave the reader.
// Tokens, session IDs, working directories, workflow commands and permissions
// are never reconstructed as executable state.
func (r *legacyReader) readHistory() error {
	profile, turbo, ultra, fast := "NULL", "NULL", "NULL", "NULL"
	if r.snapshot.Schema >= 124 {
		profile = "profile_policy"
	}
	if r.snapshot.Schema >= 127 {
		turbo = "turbo_concurrency"
	}
	if r.snapshot.Schema >= 129 {
		ultra, fast = "ultra_mode", "fast_mode"
	}
	err := r.project(`SELECT id, version, mac, connection_id AS connectionId, tracker_kind AS trackerKind,
		issue_key AS issueKey, issue_url AS issueUrl, scope_key AS scopeKey, folder, agent, account_id AS accountId,
		state, CASE WHEN state='stopped' THEN waiting END AS stoppedWaiting, mode, model, effort,
		branch, base_branch AS baseBranch, base_sha AS baseSha, worktree, repositories, session_id AS sessionId,
		agent_generation AS agentGeneration, needs_context AS needsContext, switch_context AS switchContext,
		switch_position AS switchPosition, endpoints, token_ids AS tokenIds, pr_url AS prUrl, handoff,
		CAST(created_at AS INTEGER) AS createdAt, CAST(ended_at AS INTEGER) AS endedAt,
		`+profile+` AS profilePolicy,`+turbo+` AS turboConcurrency,`+ultra+` AS ultraMode,`+fast+` AS fastMode
		FROM development_run ORDER BY created_at,id`, nil, func(f rowFields) error {
		id, version, sig := splitSignature(f)
		if !legacyRunID.MatchString(id) {
			return errIntegrity
		}
		omitNull(f, "turboConcurrency", "profilePolicy", "stoppedWaiting", "ultraMode", "fastMode", "repositories", "switchContext", "switchPosition")
		if intField(f, "agentGeneration") == 0 && !boolField(f, "needsContext") {
			delete(f, "agentGeneration")
			delete(f, "needsContext")
		}
		x := LegacyRun{ID: id, Version: version, Reason: rowIntegrity}
		if r.verify("development_run", id, version, f, sig) {
			x.ConnectionID = textField(f, "connectionId")
			x.TrackerKind = textField(f, "trackerKind")
			x.IssueKey = textField(f, "issueKey")
			x.ScopeKey = textField(f, "scopeKey")
			x.Agent = textField(f, "agent")
			x.AccountID = textField(f, "accountId")
			x.Model = historyLabel(textField(f, "model"))
			x.Effort = historyLabel(textField(f, "effort"))
			x.Branch = historyLabel(textField(f, "branch"))
			x.BaseBranch = historyLabel(textField(f, "baseBranch"))
			if sha := textField(f, "baseSha"); historySHA.MatchString(sha) {
				x.BaseSHA = sha
			}
			if pr := textField(f, "prUrl"); historyPR.MatchString(pr) {
				x.PRURL = pr
			}
			x.CreatedAt = intField(f, "createdAt")
			x.EndedAt = intField(f, "endedAt")
			x.OriginalState = textField(f, "state")
			x.State = x.OriginalState
			x.Reason = ""
			switch x.State {
			case "starting", "working", "idle":
				x.State = "interrupted"
			case "ready", "stopped", "failed", "interrupted", "discarded", "handed-off":
			default:
				x.State = "interrupted"
				x.Reason = dependencyReview
			}
		}
		r.remaining -= 512 + len(x.IssueKey) + len(x.ScopeKey)
		r.snapshot.Runs = append(r.snapshot.Runs, x)
		return nil
	})
	if err != nil {
		return err
	}
	for i := range r.snapshot.Runs {
		x := &r.snapshot.Runs[i]
		if x.Reason != "" {
			continue
		}
		var high, total int64
		if err := r.tx.QueryRowContext(r.ctx, `SELECT last_seq,coalesce((SELECT max(seq) FROM development_run_item WHERE run_id=?1),0),(SELECT count(*) FROM development_run_item WHERE run_id=?1) FROM development_run WHERE id=?1`, x.ID).Scan(&x.LastSeq, &high, &total); err != nil {
			return errIntegrity
		}
		if x.LastSeq != high || high < 0 {
			x.TranscriptIssue = "HISTORY_SEQUENCE"
			x.OmittedEvents = total
			x.LastSeq = 0
			continue
		}
		if err := r.readEvents(x); err != nil {
			return err
		}
		x.OmittedEvents = total - int64(len(x.Events))
		if !x.validTranscript() {
			x.TranscriptIssue = "HISTORY_INTEGRITY"
			x.Events = nil
			x.OmittedEvents = total
		}
	}
	return nil
}

func (r *legacyReader) readEvents(x *LegacyRun) error {
	remaining := 1900 << 10
	return r.project(`SELECT item_id AS item,seq,position,kind,payload,final AS done,context_generation AS generation,context_mac AS mac
		FROM development_run_item WHERE run_id=? AND (context_mac IS NOT NULL OR context_generation IS NOT NULL) ORDER BY position,seq`, []any{x.ID}, func(f rowFields) error {
		seq := intField(f, "seq")
		delete(f, "seq")
		_, _, sig := splitSignature(f)
		event := LegacyEvent{ID: textField(f, "item"), Kind: textField(f, "kind"), Seq: seq, Generation: intField(f, "generation"), Position: intField(f, "position"), Final: boolField(f, "done")}
		switch event.Kind {
		case "text":
			if !event.Final {
				return nil
			}
		case "user", "plan", "question":
		default:
			return nil
		}
		if seq <= 0 || event.Position < 0 || event.Generation < 0 || f["generation"] == nil || !r.verify("development_run_item", x.ID, seq, f, sig) {
			x.TranscriptIssue = "HISTORY_INTEGRITY"
			x.Events = nil
			return nil
		}
		if x.TranscriptIssue != "" || remaining < 256 {
			return nil
		}
		if !historyID.MatchString(event.ID) || historySensitive.MatchString(event.ID) {
			sum := sha256.Sum256([]byte(event.ID))
			event.ID = "event-" + hex.EncodeToString(sum[:])
		}
		if !event.projectPayload(textField(f, "payload")) {
			event = event.redacted()
		}
		encoded, err := json.Marshal(event)
		if err != nil {
			return errIntegrity
		}
		size := len(encoded) + 1
		clear(encoded)
		if size > remaining {
			return nil
		}
		remaining -= size
		r.remaining -= size
		x.Events = append(x.Events, event)
		return nil
	})
}

// The original ItemWriter already masked user-visible values. Apply an
// independent, conservative filter to its allowlisted text fields. Reject the
// entire item on suspicious content, including controls that hide a match.
var (
	historyID        = regexp.MustCompile(`^[A-Za-z0-9_.:@#-]{1,160}$`)
	historySHA       = regexp.MustCompile(`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`)
	historyPR        = regexp.MustCompile(`^https://github\.com/[A-Za-z0-9_-]{1,39}/[A-Za-z0-9_.-]{1,100}/pull/[1-9][0-9]{0,18}$`)
	historySensitive = regexp.MustCompile(`(?i)(?:api[ _-]?key|auth(?:orization)?|bearer|cookie|password|passwd|credential|secret|(?:private|access|refresh)[ _-]?key|token|passphrase|client[ _-]?id|session[ _-]?id|connection[ _-]?string|-----BEGIN|(?:sk|gh[pousr]|github_pat|glpat|xox[baprs]|ft|tok|gr|akid)[-_][A-Za-z0-9_.-]{6,}|AKIA[A-Z0-9]{16}|[a-z0-9+/_=-]{32,}|[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,}|://|(?:[/~]|[a-z]:\\)(?:users|home|var|tmp|private|\.ssh|\.gaterook|\.codex)[/\\]|\$\{[^}]+\}|<[/!]?[a-z]|\]\(|\x60\x60\x60|~~~|\b(?:curl|wget|ssh|sudo|eval|osascript)\s|[a-z_][a-z0-9_]{2,}\s*=\s*[^=])`)
)

func historyLabel(s string) string {
	if len(s) > 256 || !historyText(s) {
		return ""
	}
	return s
}
func historyText(s string) bool {
	if len(s) > 48<<10 || historySensitive.MatchString(s) {
		return false
	}
	for _, c := range s {
		if (unicode.IsControl(c) && c != '\n' && c != '\t' && c != '\r') || unicode.Is(unicode.Cf, c) {
			return false
		}
	}
	return true
}

func (e LegacyEvent) redacted() LegacyEvent {
	return LegacyEvent{ID: e.ID, Kind: e.Kind, Author: e.Author, Seq: e.Seq, Position: e.Position, Generation: e.Generation, Final: e.Final, Redacted: true}
}

func historyOptions(raw any) ([]string, bool) {
	values, ok := raw.([]any)
	if !ok || len(values) > 32 {
		return nil, false
	}
	out := make([]string, 0, len(values))
	for _, v := range values {
		option, ok := v.(string)
		if !ok || len(option) > 2048 || !historyText(option) {
			return nil, false
		}
		out = append(out, option)
	}
	return out, true
}

func (e *LegacyEvent) projectPayload(raw string) bool {
	if len(raw) > 1<<20 {
		return false
	}
	v, ok := decodeLegacy([]byte(raw))
	payload, isObject := v.(rowFields)
	if !ok || !isObject || payload["type"] != e.Kind || payload["done"] != e.Final {
		return false
	}
	e.Author = "assistant"
	switch e.Kind {
	case "user":
		e.Author = "user"
		if payload["by"] == "gaterook" {
			e.Author = "gaterook"
		}
		e.Text = textField(payload, "text")
		if _, exists := payload["requestText"]; exists {
			e.Text = textField(payload, "requestText")
		}
		if strings.HasPrefix(strings.TrimSpace(e.Text), "Use the selected task skills") || strings.HasPrefix(strings.TrimSpace(e.Text), "Continue working on ") {
			return false
		}
	case "text":
		e.Text = textField(payload, "text")
		if raw, ok := payload["questions"]; ok {
			questions, ok := raw.([]any)
			if !ok || len(questions) > 32 {
				return false
			}
			for _, q := range questions {
				item, ok := q.(rowFields)
				title := textField(item, "title")
				if !ok || title == "" || !historyText(title) {
					return false
				}
				options, ok := historyOptions(item["options"])
				if !ok {
					return false
				}
				e.Questions = append(e.Questions, LegacyQuestion{Title: title, Options: options})
			}
		}
	case "question":
		e.Text = textField(payload, "text")
		e.Header = textField(payload, "header")
		e.Answer = textField(payload, "answer")
		e.Multiple = boolField(payload, "multiple")
		e.Choices, ok = historyOptions(payload["choices"])
		if !ok || !historyText(e.Header) || !historyText(e.Answer) {
			return false
		}
	case "plan":
		steps, ok := payload["steps"].([]any)
		if !ok || len(steps) > 100 {
			return false
		}
		for _, step := range steps {
			item, ok := step.(rowFields)
			text, status := textField(item, "text"), textField(item, "status")
			if !ok || text == "" || !historyText(text) || !slices.Contains([]string{"pending", "in_progress", "completed"}, status) {
				return false
			}
			e.Steps = append(e.Steps, LegacyStep{Text: text, Status: status})
		}
	default:
		return false
	}
	return historyText(e.Text) && (e.Text != "" || len(e.Questions) > 0 || len(e.Steps) > 0)
}

// The signed header and optional dialogue have separate provenance. A failed
// dialogue never invalidates a verified header or becomes a partial transcript.
// Item updates in place leave legitimate sequence gaps and maintain positions.
func (x *LegacyRun) validTranscript() bool {
	if x.Version < 0 || x.LastSeq < 0 || x.OmittedEvents < 0 {
		return false
	}
	if x.Reason != "" {
		return x.TranscriptIssue == "" && len(x.Events) == 0
	}
	switch x.TranscriptIssue {
	case "HISTORY_INTEGRITY", "HISTORY_SEQUENCE":
		return len(x.Events) == 0
	case "":
	default:
		return false
	}
	ids := map[string]bool{}
	seqs := map[int64]bool{}
	var lastPosition int64
	for i, e := range x.Events {
		if !historyID.MatchString(e.ID) || ids[e.ID] || e.Generation < 0 || e.Position < 0 || e.Seq <= 0 || e.Seq > x.LastSeq || seqs[e.Seq] ||
			e.Position > e.Seq || (i > 0 && e.Position <= lastPosition) {
			return false
		}
		switch e.Kind {
		case "text":
			if !e.Final {
				return false
			}
		case "user", "question", "plan":
		default:
			return false
		}
		lastPosition = e.Position
		ids[e.ID], seqs[e.Seq] = true, true
	}
	return true
}
