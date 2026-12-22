-- Bind the accepted share assignments to the request until its approval arrives.
ALTER TABLE team_request ADD COLUMN distribution_hash TEXT;
