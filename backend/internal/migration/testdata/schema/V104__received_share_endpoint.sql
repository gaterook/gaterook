-- Keep the id after a local deletion so syncing the grant respects that decision.
ALTER TABLE team_grant ADD COLUMN received_endpoint_id VARCHAR(36);

-- Accepting with a current session keeps the original identity verification time.
ALTER TABLE team_request ADD COLUMN identity_issued_at TIMESTAMP;
