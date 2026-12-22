-- An issue tracker's token (Development › Tasks) is a secret of its own kind: owner_kind 'tracker', owner = the
-- tracker connection, field 'token'. SQLite can't change a CHECK constraint in place, so secret is rebuilt.
--
-- secret_version and secret_lease reference secret ON DELETE CASCADE, and dropping secret deletes the rows that
-- cascade from it (V92's recipe, which rebuilds a table nothing cascades from, would destroy every stored value
-- here). So the three tables are copied first, dropped child-first, recreated, and filled parent-first. Every id,
-- ciphertext, wrapped key, version, row MAC (V86) and unconfirmed rotation (V90) is copied as it is.
CREATE TABLE secret_copy AS SELECT * FROM secret;
CREATE TABLE secret_version_copy AS SELECT * FROM secret_version;
CREATE TABLE secret_lease_copy AS SELECT * FROM secret_lease;

DROP TABLE secret_lease;
DROP TABLE secret_version;
DROP TABLE secret;

CREATE TABLE secret (
  id                VARCHAR(36)   NOT NULL PRIMARY KEY,
  name              VARCHAR(128)  NOT NULL UNIQUE,
  kind              VARCHAR(12)   NOT NULL CHECK (kind IN ('local', 'reference', 'dynamic')),
  owner_kind        VARCHAR(16)   NOT NULL
                    CHECK (owner_kind IN ('connection', 'store', 'mcp-server', 'notification', 'tunnel', 'audit-export',
                                          'tracker')),
  owner_id          VARCHAR(36)   NOT NULL,
  field             VARCHAR(256)  NOT NULL,
  ref_uri           VARCHAR(1024),
  store_id          VARCHAR(36)   REFERENCES external_store (id),
  current_version   INTEGER,
  remote_version    VARCHAR(64),
  remote_checked_at TIMESTAMP,
  rotated_at        TIMESTAMP,
  created_at        TIMESTAMP     NOT NULL,
  version           BIGINT        NOT NULL,
  mac               BLOB,
  UNIQUE (owner_kind, owner_id, field)
);
INSERT INTO secret (id, name, kind, owner_kind, owner_id, field, ref_uri, store_id, current_version, remote_version,
                    remote_checked_at, rotated_at, created_at, version, mac)
SELECT id, name, kind, owner_kind, owner_id, field, ref_uri, store_id, current_version, remote_version,
       remote_checked_at, rotated_at, created_at, version, mac
FROM secret_copy;

CREATE TABLE secret_version (
  id             VARCHAR(36)   NOT NULL PRIMARY KEY,
  secret_id      VARCHAR(36)   NOT NULL REFERENCES secret (id) ON DELETE CASCADE,
  secret_version INTEGER       NOT NULL,
  state          VARCHAR(12)   NOT NULL CHECK (state IN ('pending', 'current', 'previous', 'destroyed')),
  ciphertext     BLOB,
  wrapped_dek    BLOB,
  key_id         BIGINT,
  enc_format     INTEGER       NOT NULL,
  ref_uri        VARCHAR(1024),
  created_at     TIMESTAMP     NOT NULL,
  destroyed_at   TIMESTAMP,
  unconfirmed_at TIMESTAMP,
  UNIQUE (secret_id, secret_version)
);
INSERT INTO secret_version (id, secret_id, secret_version, state, ciphertext, wrapped_dek, key_id, enc_format, ref_uri,
                            created_at, destroyed_at, unconfirmed_at)
SELECT id, secret_id, secret_version, state, ciphertext, wrapped_dek, key_id, enc_format, ref_uri, created_at,
       destroyed_at, unconfirmed_at
FROM secret_version_copy;
-- Re-wrap progress while the master key rotates.
CREATE INDEX secret_version_key ON secret_version (key_id) WHERE wrapped_dek IS NOT NULL;

CREATE TABLE secret_lease (
  lease_id   VARCHAR(256) NOT NULL PRIMARY KEY,
  store_id   VARCHAR(36)  NOT NULL REFERENCES external_store (id),
  secret_id  VARCHAR(36)  NOT NULL REFERENCES secret (id) ON DELETE CASCADE,
  issued_at  TIMESTAMP    NOT NULL,
  expires_at TIMESTAMP    NOT NULL,
  revoked_at TIMESTAMP
);
INSERT INTO secret_lease (lease_id, store_id, secret_id, issued_at, expires_at, revoked_at)
SELECT lease_id, store_id, secret_id, issued_at, expires_at, revoked_at
FROM secret_lease_copy;

DROP TABLE secret_lease_copy;
DROP TABLE secret_version_copy;
DROP TABLE secret_copy;
