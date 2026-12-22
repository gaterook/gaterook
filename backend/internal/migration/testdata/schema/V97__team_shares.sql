-- Shares this home offers as their source, and the grants it holds as source or recipient (docs/teams.md §6–§9).
-- Every row carries a row MAC: a share's pairs and ceilings decide what teammates may call, a grant's state decides
-- whether they still may. The signed statements are kept as they were exchanged.

-- pairs: the allowlist, a JSON array of {"connection": <connection id>, "tool": <name>, "ceiling": <mode>}, the most
-- a teammate's call of that pair may run in (READ_ONLY, APPROVAL, or BYPASS where the share allows it).
CREATE TABLE team_share (
  id            VARCHAR(40)  NOT NULL PRIMARY KEY,
  org_id        VARCHAR(40)  NOT NULL,
  team_id       VARCHAR(40),
  endpoint_id   VARCHAR(36)  REFERENCES endpoint (id) ON DELETE SET NULL,
  mode          VARCHAR(8)   NOT NULL CHECK (mode IN ('remote', 'copy')),
  env           VARCHAR(8)   NOT NULL CHECK (env IN ('dev', 'stage', 'prod')),
  title         VARCHAR(80)  NOT NULL,
  access        VARCHAR(8)   NOT NULL CHECK (access IN ('anytime', 'ask')),
  updates       VARCHAR(8)   NOT NULL CHECK (updates IN ('auto', 'confirm')),
  pairs         VARCHAR(65536) NOT NULL,
  offer_jws     VARCHAR(16384) NOT NULL,
  share_version BIGINT       NOT NULL,
  catalog_hash  VARCHAR(43),
  state         VARCHAR(10)  NOT NULL CHECK (state IN ('active', 'paused', 'revoked')),
  expires_at    TIMESTAMP    NOT NULL,
  created_at    TIMESTAMP    NOT NULL,
  mac           BLOB,
  version       BIGINT       NOT NULL
);

-- role: this home's side of the grant. The counterpart is the device and account on the other side, as this home
-- verified them. window_until: for an "ask me each time" share, the end of the access window the host opened
-- (window_open with no end: until revoked).
CREATE TABLE team_grant (
  id                   VARCHAR(40)  NOT NULL PRIMARY KEY,
  share_id             VARCHAR(40)  NOT NULL,
  role                 VARCHAR(10)  NOT NULL CHECK (role IN ('source', 'recipient')),
  mode                 VARCHAR(8)   NOT NULL CHECK (mode IN ('remote', 'copy')),
  org_id               VARCHAR(40)  NOT NULL,
  env                  VARCHAR(8)   NOT NULL CHECK (env IN ('dev', 'stage', 'prod')),
  title                VARCHAR(80)  NOT NULL,
  counterpart_account  VARCHAR(200) NOT NULL,
  counterpart_device   VARCHAR(43)  NOT NULL,
  counterpart_name     VARCHAR(200),
  counterpart_email    VARCHAR(320),
  external             BOOLEAN      NOT NULL,
  request_id           VARCHAR(40)  NOT NULL,
  approval_jws         VARCHAR(16384) NOT NULL,
  catalog_hash         VARCHAR(43),
  share_version        BIGINT       NOT NULL,
  state                VARCHAR(10)  NOT NULL CHECK (state IN ('live', 'paused', 'revoked', 'expired')),
  window_open          BOOLEAN      NOT NULL,
  window_until         TIMESTAMP,
  expires_at           TIMESTAMP    NOT NULL,
  lease_until          TIMESTAMP,
  lease_seq            BIGINT,
  connection_id        VARCHAR(36),
  created_at           TIMESTAMP    NOT NULL,
  revoked_at           TIMESTAMP,
  mac                  BLOB,
  version              BIGINT       NOT NULL
);
CREATE INDEX team_grant_share ON team_grant (share_id);
