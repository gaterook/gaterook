-- What a person set for one project or repository of a tracker connection: where its code lives on this computer, the
-- branch work starts from, and the agent and account that take its issues by default. Under a row MAC: a folder or a
-- branch edited outside GateRook is not used.
CREATE TABLE development_scope (
  connection_id      VARCHAR(36)  NOT NULL REFERENCES tracker_connection (id) ON DELETE CASCADE,
  scope_key          VARCHAR(160) NOT NULL,
  folder             VARCHAR(1024),
  base_branch        VARCHAR(255),
  default_agent      VARCHAR(32),
  default_account_id VARCHAR(36),
  version            BIGINT       NOT NULL,
  mac                BLOB,
  PRIMARY KEY (connection_id, scope_key)
);
