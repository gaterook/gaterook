-- A root's highest verified owner signature and random nonce survive restarts and changes of donor.
-- Credential bytes stay in the grant-bound sealed copy and are wiped when that grant ends.
CREATE TABLE team_host_archive (
  scope TEXT PRIMARY KEY NOT NULL,
  manifest BLOB NOT NULL
);

-- Older recipients can acknowledge their copy before upgrading to verify its owner archive.
ALTER TABLE team_grant ADD COLUMN archive_delivered_version BIGINT;
