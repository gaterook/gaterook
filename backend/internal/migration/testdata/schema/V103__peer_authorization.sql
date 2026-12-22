-- Authorization evidence is added to a pin's MAC when its first scoped certificate is verified.
ALTER TABLE team_pin ADD COLUMN address_evidence TEXT;

CREATE TABLE team_peer_usage (
    org_id TEXT NOT NULL,
    account_key TEXT NOT NULL,
    bucket_ms INTEGER NOT NULL,
    calls INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (org_id, account_key, bucket_ms)
);
CREATE INDEX idx_team_peer_usage_expiry ON team_peer_usage(bucket_ms);

-- Retried as the signing device. The service deduplicates by signed statement identity.
CREATE TABLE team_pending_statement (
    id TEXT PRIMARY KEY NOT NULL,
    device TEXT NOT NULL,
    share_id TEXT NOT NULL,
    attempted INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    statement TEXT NOT NULL
);
CREATE INDEX idx_team_pending_share ON team_pending_statement(share_id);
