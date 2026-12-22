-- A null history preserves the MAC of existing accounts. Their opened runs supply the initial model choices.
ALTER TABLE agent_account ADD COLUMN recent_models VARCHAR(386);

CREATE INDEX development_run_account_model_created
  ON development_run (account_id, model, created_at DESC, id DESC) WHERE session_id IS NOT NULL;
