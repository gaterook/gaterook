-- Each row is a separately priced provider measurement, attributed to the run and model that produced it.
-- Sample keys are local hashes. USD is decimal text so a reported price retains its precision.
CREATE TABLE development_usage_sample (
  run_id VARCHAR(40) NOT NULL REFERENCES development_run (id) ON DELETE CASCADE,
  sample_id VARCHAR(64) NOT NULL,
  agent VARCHAR(32) NOT NULL,
  model VARCHAR(128),
  input_tokens BIGINT,
  cached_tokens BIGINT,
  written_tokens BIGINT,
  output_tokens BIGINT,
  reported_usd TEXT,
  estimated_usd TEXT,
  measured_at BIGINT NOT NULL,
  PRIMARY KEY (run_id, sample_id)
);
CREATE INDEX development_usage_range ON development_usage_sample (measured_at);

-- Durable high-water marks let resumed sessions report lifetime totals without charging for old turns again.
CREATE TABLE development_usage_counter (
  run_id VARCHAR(40) NOT NULL REFERENCES development_run (id) ON DELETE CASCADE,
  counter_id VARCHAR(64) NOT NULL,
  input_tokens BIGINT,
  cached_tokens BIGINT,
  written_tokens BIGINT,
  output_tokens BIGINT,
  reported_usd TEXT,
  PRIMARY KEY (run_id, counter_id)
);
