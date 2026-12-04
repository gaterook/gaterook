-- Teammates' calls through remote access (docs/teams.md §7) are audited and approved under the principal kind and
-- ingress TEAM_PEER. SQLite can't change a CHECK constraint in place, so approval and tool_call are rebuilt with every
-- row, id, optimistic version, MAC and audit hash unchanged: the approval MACs and the audit chain cover column values,
-- none of which changes.
--
-- approval_event and notify_delivery reference approval (id) ON DELETE CASCADE, so dropping approval deletes their
-- rows: they are copied first and put back after approval holds its rows again. The foreign key checks wait for the
-- commit (defer_foreign_keys lasts for this transaction only). Dropping tool_call fires no trigger; its append-only
-- triggers are created again with the table, as are all indexes.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE approval_event_copy AS SELECT id, approval_id, at, kind, detail FROM approval_event;
CREATE TABLE notify_delivery_copy AS SELECT id, approval_id, channel, target, external_ref, offered_approve, state,
  error, sent_at, resolved_at, version FROM notify_delivery;
CREATE TABLE approval_copy AS SELECT id, call_id, endpoint_id, endpoint_slug, connection_id, connection_name, tool,
  tool_key, env, principal_kind, principal_id, client_label, call_canonical, digest, action, action_sha256,
  prepared_state, agent_note, rule_id, comment_policy, status, comment, decided_via, decided_external_id, decided_at,
  expires_at, created_at, executed_at, executed_sha256, result_masked, result_expires_at, error, trace_context, mac,
  version FROM approval;

DROP TABLE approval;

CREATE TABLE approval (
  id                  VARCHAR(40)   NOT NULL PRIMARY KEY,
  call_id             VARCHAR(40)   NOT NULL,
  endpoint_id         VARCHAR(36)   REFERENCES endpoint (id) ON DELETE SET NULL,
  endpoint_slug       VARCHAR(63)   NOT NULL,
  connection_id       VARCHAR(36)   REFERENCES connection (id) ON DELETE SET NULL,
  connection_name     VARCHAR(64),
  tool                VARCHAR(128)  NOT NULL,
  tool_key            VARCHAR(256)  NOT NULL,
  env                 VARCHAR(8)    NOT NULL CHECK (env IN ('dev', 'stage', 'prod')),
  principal_kind      VARCHAR(12)   NOT NULL
                      CHECK (principal_kind IN ('LOCAL_TOKEN', 'BRIDGE', 'OAUTH', 'PLAYGROUND', 'TEAM_PEER')),
  principal_id        VARCHAR(40)   NOT NULL,
  client_label        VARCHAR(64),
  call_canonical      CLOB          NOT NULL,
  digest              VARCHAR(64)   NOT NULL,
  action              CLOB          NOT NULL,
  action_sha256       VARCHAR(64)   NOT NULL,
  prepared_state      CLOB,
  agent_note          VARCHAR(500),
  rule_id             VARCHAR(128)  NOT NULL,
  comment_policy      VARCHAR(12)   NOT NULL CHECK (comment_policy IN ('optional', 'recommended', 'required')),
  status              VARCHAR(12)   NOT NULL
                      CHECK (status IN ('pending', 'running', 'completed', 'rejected', 'expired', 'failed', 'cancelled')),
  comment             VARCHAR(2000),
  decided_via         VARCHAR(24),
  decided_external_id VARCHAR(64),
  decided_at          TIMESTAMP,
  expires_at          TIMESTAMP     NOT NULL,
  created_at          TIMESTAMP     NOT NULL,
  executed_at         TIMESTAMP,
  executed_sha256     VARCHAR(64),
  result_masked       CLOB,
  result_expires_at   TIMESTAMP,
  error               VARCHAR(1000),
  trace_context       VARCHAR(128),
  mac                 BLOB,
  version             BIGINT        NOT NULL
);
INSERT INTO approval (id, call_id, endpoint_id, endpoint_slug, connection_id, connection_name, tool, tool_key, env,
  principal_kind, principal_id, client_label, call_canonical, digest, action, action_sha256, prepared_state,
  agent_note, rule_id, comment_policy, status, comment, decided_via, decided_external_id, decided_at, expires_at,
  created_at, executed_at, executed_sha256, result_masked, result_expires_at, error, trace_context, mac, version)
SELECT id, call_id, endpoint_id, endpoint_slug, connection_id, connection_name, tool, tool_key, env, principal_kind,
  principal_id, client_label, call_canonical, digest, action, action_sha256, prepared_state, agent_note, rule_id,
  comment_policy, status, comment, decided_via, decided_external_id, decided_at, expires_at, created_at, executed_at,
  executed_sha256, result_masked, result_expires_at, error, trace_context, mac, version
FROM approval_copy;
CREATE INDEX approval_created ON approval (created_at);
CREATE INDEX approval_dedup ON approval (endpoint_id, principal_id, digest) WHERE status = 'pending';
CREATE INDEX approval_pending ON approval (status, expires_at);

INSERT INTO approval_event (id, approval_id, at, kind, detail)
SELECT id, approval_id, at, kind, detail FROM approval_event_copy;
INSERT INTO notify_delivery (id, approval_id, channel, target, external_ref, offered_approve, state, error, sent_at,
  resolved_at, version)
SELECT id, approval_id, channel, target, external_ref, offered_approve, state, error, sent_at, resolved_at, version
FROM notify_delivery_copy;

DROP TABLE approval_copy;
DROP TABLE approval_event_copy;
DROP TABLE notify_delivery_copy;

CREATE TABLE tool_call_copy AS SELECT * FROM tool_call;

DROP TABLE tool_call;

CREATE TABLE tool_call (
  id                INTEGER       PRIMARY KEY AUTOINCREMENT,
  call_id           VARCHAR(40)   NOT NULL,
  phase             VARCHAR(10)   NOT NULL CHECK (phase IN ('received', 'resolved', 'completed')),
  created_at        TIMESTAMP     NOT NULL,
  hour_bucket       BIGINT        NOT NULL,
  endpoint_slug     VARCHAR(63)   NOT NULL,
  tool_name         VARCHAR(128)  NOT NULL,
  tool_key          VARCHAR(256),
  connection_name   VARCHAR(64),
  env               VARCHAR(8)    CHECK (env IN ('dev', 'stage', 'prod')),
  client            VARCHAR(32),
  client_info       CLOB,
  token_label       VARCHAR(64),
  principal_kind    VARCHAR(12)   CHECK (principal_kind IN ('LOCAL_TOKEN', 'BRIDGE', 'OAUTH', 'PLAYGROUND', 'TEAM_PEER')),
  ingress           VARCHAR(10)   CHECK (ingress IN ('LOCAL', 'PLAYGROUND', 'TUNNEL', 'TEAM_PEER')),
  caller_ip         VARCHAR(45),
  protocol_version  VARCHAR(10),
  approval_delivery VARCHAR(8)    CHECK (approval_delivery IN ('mrtr', 'handle', 'task')),
  trace_id          VARCHAR(32),
  span_id           VARCHAR(16),
  args_masked       CLOB,
  args_sha256       VARCHAR(64),
  classification    VARCHAR(10)   CHECK (classification IN ('READ', 'MUTATION', 'DENY')),
  decision          VARCHAR(10)   NOT NULL
                    CHECK (decision IN ('allowed', 'approved', 'pending', 'denied', 'rejected', 'expired', 'error')),
  rule_id           VARCHAR(128),
  approval_id       VARCHAR(40),
  duration_ms       BIGINT,
  gateway_ms        BIGINT,
  resource_ms       BIGINT,
  approval_wait_ms  BIGINT,
  result_bytes      BIGINT,
  result_sha256     VARCHAR(64),
  result_preview    CLOB,
  masked_count      INTEGER,
  truncated         BOOLEAN,
  error_kind        VARCHAR(24),
  error_message     VARCHAR(1000),
  facets            CLOB,
  action_sha256     VARCHAR(64),
  executed_sha256   VARCHAR(64),
  outcome_unknown   BOOLEAN,
  decided_via       VARCHAR(24),
  comment_sha256    VARCHAR(64),
  prev_sha256       VARCHAR(64)   NOT NULL,
  row_sha256        VARCHAR(64)   NOT NULL,
  request_bytes     BIGINT
);
INSERT INTO tool_call (id, call_id, phase, created_at, hour_bucket, endpoint_slug, tool_name, tool_key,
  connection_name, env, client, client_info, token_label, principal_kind, ingress, caller_ip, protocol_version,
  approval_delivery, trace_id, span_id, args_masked, args_sha256, classification, decision, rule_id, approval_id,
  duration_ms, gateway_ms, resource_ms, approval_wait_ms, result_bytes, result_sha256, result_preview, masked_count,
  truncated, error_kind, error_message, facets, action_sha256, executed_sha256, outcome_unknown, decided_via,
  comment_sha256, prev_sha256, row_sha256, request_bytes)
SELECT id, call_id, phase, created_at, hour_bucket, endpoint_slug, tool_name, tool_key, connection_name, env, client,
  client_info, token_label, principal_kind, ingress, caller_ip, protocol_version, approval_delivery, trace_id, span_id,
  args_masked, args_sha256, classification, decision, rule_id, approval_id, duration_ms, gateway_ms, resource_ms,
  approval_wait_ms, result_bytes, result_sha256, result_preview, masked_count, truncated, error_kind, error_message,
  facets, action_sha256, executed_sha256, outcome_unknown, decided_via, comment_sha256, prev_sha256, row_sha256,
  request_bytes
FROM tool_call_copy;
DROP TABLE tool_call_copy;

CREATE INDEX tool_call_approval ON tool_call (approval_id) WHERE approval_id IS NOT NULL;
CREATE INDEX tool_call_bucket ON tool_call (hour_bucket, decision);
CREATE INDEX tool_call_call ON tool_call (call_id);
CREATE INDEX tool_call_conn ON tool_call (connection_name, created_at);
CREATE INDEX tool_call_ep ON tool_call (endpoint_slug, created_at);
CREATE INDEX tool_call_time ON tool_call (created_at);
CREATE INDEX tool_call_token ON tool_call (token_label, created_at);
CREATE INDEX tool_call_tool ON tool_call (tool_name, created_at);
CREATE INDEX tool_call_trace ON tool_call (trace_id);

CREATE TRIGGER tool_call_no_update BEFORE UPDATE ON tool_call
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only');
END;
CREATE TRIGGER tool_call_no_early_delete BEFORE DELETE ON tool_call
WHEN OLD.created_at > (unixepoch('now', '-365 days') * 1000)
BEGIN
  SELECT RAISE(ABORT, 'audit is kept at least 1 year');
END;
