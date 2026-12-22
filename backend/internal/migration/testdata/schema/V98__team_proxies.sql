-- The proxy roles this home accepted for an organization (docs/teams.md §6): an admin's signed designation and this
-- device's signed acceptance. A relay carries other members' end-to-end encrypted sessions; a serving proxy serves
-- shares that opt in. Under a row MAC: a role edited outside GateRook relays and serves nothing.
CREATE TABLE team_proxy (
  org_id          VARCHAR(40)    NOT NULL PRIMARY KEY,
  roles           VARCHAR(40)    NOT NULL,
  team_id         VARCHAR(40),
  designation_jws VARCHAR(16384) NOT NULL,
  acceptance_jws  VARCHAR(16384) NOT NULL,
  state           VARCHAR(10)    NOT NULL CHECK (state IN ('active', 'stopped')),
  until_at        TIMESTAMP,
  accepted_at     TIMESTAMP      NOT NULL,
  mac             BLOB,
  version         BIGINT         NOT NULL
);
