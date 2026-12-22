-- Development: the accounts of coding agents (Claude Code, Codex, Cursor, GitHub Copilot, Antigravity) on this computer.
-- The "usual" account of an agent is the folder its program uses by itself (folder is NULL: the core knows it);
-- an added account has a folder of its own under the gateway home, <home>/agents/<agent>/<slug>. No credential is
-- stored: the programs sign in themselves and keep their tokens in their folders or the OS keyring.
-- The row's MAC covers the agent, name, folder, usual and default flags: a folder edited in gateway.db by anything but
-- the core would point a program, or a removal, at another place, so such a row is refused.
CREATE TABLE agent_account (
  id            VARCHAR(40)   NOT NULL PRIMARY KEY,
  agent         VARCHAR(16)   NOT NULL,
  name          VARCHAR(64)   NOT NULL,
  folder        VARCHAR(1024),
  usual         BOOLEAN       NOT NULL,
  is_default    BOOLEAN       NOT NULL,
  signed_in_as  VARCHAR(256),
  plan          VARCHAR(64),
  limited_until TIMESTAMP,
  created_at    TIMESTAMP     NOT NULL,
  version       BIGINT        NOT NULL,
  mac           BLOB,
  UNIQUE (agent, name)
);
