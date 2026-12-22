-- The reviewed summary for the new agent's first message is covered by the run's existing row MAC.
ALTER TABLE development_run ADD COLUMN switch_context TEXT;
ALTER TABLE development_run ADD COLUMN switch_position BIGINT;

-- The current provider's checkpoint advances independently of the run version reviewed in the switch dialog.
CREATE TABLE development_run_memory (
  run_id VARCHAR(40) PRIMARY KEY REFERENCES development_run (id) ON DELETE CASCADE,
  generation BIGINT NOT NULL,
  start_seq BIGINT NOT NULL,
  covered_seq BIGINT NOT NULL,
  summary TEXT NOT NULL,
  mac BLOB NOT NULL
);

-- Only dialogue authenticated for its original recipient can be sent for automatic compaction.
ALTER TABLE development_run_item ADD COLUMN context_generation BIGINT;
ALTER TABLE development_run_item ADD COLUMN context_mac BLOB;
CREATE INDEX development_run_context_delta ON development_run_item (run_id, context_generation, seq)
  WHERE context_mac IS NOT NULL;
