-- Copies (docs/teams.md §8, §9): a share whose endpoint, connections and secrets travel to the recipient's computer
-- in a sealed package, and run there under leases that only the source's device renews.

-- lease_iat: when the source's device signed the grant's latest lease, as the recipient verified it; a time no clock of
-- this computer can go back behind. delivered_version: on the source's side, the share version whose package the
-- recipient's device confirmed with a signed receipt. Each is part of the row's MAC only when it is set, so rows
-- written before these columns verify as they are.
ALTER TABLE team_grant ADD COLUMN lease_iat TIMESTAMP;
ALTER TABLE team_grant ADD COLUMN delivered_version BIGINT;

-- The package of a copy this home received, as the source's device signed it: body holds the package's bytes sealed
-- with AES-256-GCM under the master key's team-seal key and bound to this row, hash their SHA-256 and statement_jws
-- the source device's package statement naming the share, the grant, the version, the hash and the size. A newer
-- package replaces it; one of a lower version never does. applied_version is the version whose endpoint and
-- connections this home made from it (null until the person adds it); endpoint_id that endpoint and connections the
-- ids of those connections (a JSON array), so they are known as the copy's whatever their own rows say. suspended:
-- the copy's lease ran out and its connections serve no call until a new lease comes.
CREATE TABLE team_copy (
  grant_id              VARCHAR(40)    NOT NULL PRIMARY KEY,
  share_version         BIGINT         NOT NULL,
  hash                  VARCHAR(43)    NOT NULL,
  size                  BIGINT         NOT NULL,
  body                  BLOB           NOT NULL,
  statement_jws         VARCHAR(16384) NOT NULL,
  received_at           TIMESTAMP      NOT NULL,
  applied_version       BIGINT,
  endpoint_id           VARCHAR(36),
  connections           VARCHAR(8192),
  suspended             BOOLEAN        NOT NULL,
  mac                   BLOB,
  version               BIGINT         NOT NULL
);
