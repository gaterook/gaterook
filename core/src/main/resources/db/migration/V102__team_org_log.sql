-- Organizations as this home verified them (docs/teams.md §6, §11). An organization is a hash-linked log of signed
-- operations that the Team Service keeps and every GateRook replays by itself: who belongs to it, who administers
-- it and who hosts in it is what the log says, never what the service answers. Every row carries a row MAC.

-- The roles a computer holds are entries of its organization's log now (host.designate, host.accept), so the table
-- that kept the statements of before goes.
DROP TABLE team_proxy;

-- One organization this home follows. genesis is the hash of entry 0 as the person saw it at first contact: a log
-- that starts with another genesis is another organization. seq and head name the last entry this home verified;
-- state is the replay's result at that head, as canonical JSON; checkpoint is the newest checkpoint of the Team
-- Service that covers the head, and checkpoint_at the time it states. problem: the log forked, an entry broke a
-- rule, or an entry was shown long after its operation expired; proof keeps what shows it.
CREATE TABLE team_org (
  org_id        VARCHAR(40)      NOT NULL PRIMARY KEY,
  genesis       VARCHAR(43)      NOT NULL,
  pinned_at     TIMESTAMP        NOT NULL,
  seq           BIGINT           NOT NULL,
  head          VARCHAR(43)      NOT NULL,
  state         VARCHAR(4194304) NOT NULL,
  checkpoint    VARCHAR(2048),
  checkpoint_at TIMESTAMP,
  problem       VARCHAR(10)      CHECK (problem IN ('fork', 'invalid', 'late')),
  proof         VARCHAR(4194304),
  problem_at    TIMESTAMP,
  mac           BLOB,
  version       BIGINT           NOT NULL
);

-- The entries this home verified, as the Team Service sent them. id is the organization, a colon and the position.
-- seen_at is when this home first saw the entry, by its own clock.
CREATE TABLE team_org_entry (
  id      VARCHAR(64)    NOT NULL PRIMARY KEY,
  org_id  VARCHAR(40)    NOT NULL,
  seq     BIGINT         NOT NULL,
  hash    VARCHAR(43)    NOT NULL,
  entry   VARCHAR(1048576) NOT NULL,
  seen_at TIMESTAMP      NOT NULL,
  mac     BLOB,
  version BIGINT         NOT NULL,
  UNIQUE (org_id, seq)
);
