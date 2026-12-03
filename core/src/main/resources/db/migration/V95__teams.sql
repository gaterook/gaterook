-- Team features (docs/teams.md §4, §5). One device key per GateRook home, the account it is signed in to,
-- and the device keys of other people's devices that this home verified itself (pins). Private material is sealed
-- under the master key's team-seal key (AES-256-GCM, bound to its table, row and column), and none of it may leave in
-- a backup: a restored home is a new device.

-- The home's device key. account_key names the account it served and account_label its address, shown when that
-- account signs in again; a different account signing in gets a new key.
CREATE TABLE team_device (
  id             INTEGER      NOT NULL PRIMARY KEY CHECK (id = 1),
  device_id      VARCHAR(43)  NOT NULL,
  public_key     BLOB         NOT NULL,
  private_key    BLOB         NOT NULL,
  account_key    VARCHAR(200),
  account_label  VARCHAR(320),
  created_at     TIMESTAMP    NOT NULL,
  mac            BLOB,
  version        BIGINT       NOT NULL
);

-- The signed-in account (absent when signed out): its identity as the identity provider vouched for it, and the
-- sealed refresh tokens of the identity provider and of the Team Service.
CREATE TABLE team_account (
  id              INTEGER       NOT NULL PRIMARY KEY CHECK (id = 1),
  provider        VARCHAR(16)   NOT NULL,
  account_key     VARCHAR(200)  NOT NULL,
  account_id      VARCHAR(64)   NOT NULL,
  organization    VARCHAR(253),
  email           VARCHAR(320),
  name            VARCHAR(200),
  device_id       VARCHAR(43)   NOT NULL,
  idp_refresh     BLOB,
  session_refresh BLOB,
  session_expires TIMESTAMP,
  revalidate_by   TIMESTAMP,
  signed_in_at    TIMESTAMP     NOT NULL,
  mac             BLOB,
  version         BIGINT        NOT NULL
);

-- Other devices this home verified through their identity-bound certificates (docs/teams.md §4). A revoked device stays
-- as a tombstone and is never pinned again.
CREATE TABLE team_pin (
  device_id         VARCHAR(43)   NOT NULL PRIMARY KEY,
  account_key       VARCHAR(200)  NOT NULL,
  public_jwk        VARCHAR(512)  NOT NULL,
  state             VARCHAR(12)   NOT NULL CHECK (state IN ('pinned', 'revoked')),
  certificate_hash  VARCHAR(43)   NOT NULL,
  token_iat         TIMESTAMP     NOT NULL,
  first_verified_at TIMESTAMP     NOT NULL,
  reconfirmed_at    TIMESTAMP,
  mac               BLOB,
  version           BIGINT        NOT NULL
);
CREATE INDEX team_pin_account ON team_pin (account_key);
