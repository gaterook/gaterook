-- An account on an issue tracker (Jira or GitHub Issues) that Development › Tasks reads and writes. The token is
-- not here: it is a secret of owner kind 'tracker' (V110). kind has no CHECK: the tracker registry names the kinds, so
-- a new tracker needs no migration. The row is under a row MAC (name, kind, address, account and settings decide where
-- the token is sent), so an edit outside GateRook leaves the connection unused.
CREATE TABLE tracker_connection (
  id           VARCHAR(36)  NOT NULL PRIMARY KEY,
  kind         VARCHAR(16)  NOT NULL,
  name         VARCHAR(64)  NOT NULL UNIQUE,
  base_url     VARCHAR(512) NOT NULL,
  deployment   VARCHAR(16),
  login        VARCHAR(256),
  account_id   VARCHAR(128),
  account_name VARCHAR(256),
  settings     CLOB         NOT NULL,
  connected_at TIMESTAMP    NOT NULL,
  version      BIGINT       NOT NULL,
  mac          BLOB
);
