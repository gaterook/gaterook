-- Chat items from different provider sessions keep distinct identities within the same run.
ALTER TABLE development_run ADD COLUMN agent_generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE development_run ADD COLUMN needs_context BOOLEAN NOT NULL DEFAULT FALSE;
