-- Existing accounts keep their original MAC until the next selection.
ALTER TABLE agent_account ADD COLUMN recent_effort VARCHAR(8);
ALTER TABLE agent_account ADD COLUMN last_used_at TIMESTAMP;
