-- Who approves a teammate's calls on a remote-access share (docs/teams.md §7): the host ('host', the default: its
-- modes and the share's ceilings hold calls for the host's approval), or only the recipient ('recipient': the host
-- runs what arrives, and the recipient's GateRook asks its own person before a call leaves their computer).
ALTER TABLE team_share ADD COLUMN approvals VARCHAR(10) NOT NULL DEFAULT 'host'
  CHECK (approvals IN ('host', 'recipient'));
