-- Development: a coding agent's run on one issue, in a git worktree of its own, and what was said and done in it.
-- connection_id has no foreign key: a run outlives the tracker connection it came from. The row's MAC covers what
-- decides where the agent works and what it may do (folder, worktree, branch, base, agent, account, mode, model, the
-- agent's own conversation id, endpoints and tokens): such a row edited in gateway.db by anything but the core is
-- refused. A run's items are its conversation: one row per item, updated in place while it streams; seq is the run's
-- change counter (an updated item gets a new one, so "items after seq" are the changes since), position its place.
CREATE TABLE development_run (
  id            VARCHAR(40)   NOT NULL PRIMARY KEY,
  connection_id VARCHAR(36)   NOT NULL,
  tracker_kind  VARCHAR(16)   NOT NULL,
  issue_key     VARCHAR(160)  NOT NULL,
  issue_url     VARCHAR(1024),
  issue_summary VARCHAR(512),
  scope_key     VARCHAR(160),
  folder        VARCHAR(1024) NOT NULL,
  agent         VARCHAR(32)   NOT NULL,
  account_id    VARCHAR(40),
  state         VARCHAR(16)   NOT NULL,
  mode          VARCHAR(16)   NOT NULL,
  model         VARCHAR(128),
  effort        VARCHAR(16),
  branch        VARCHAR(255)  NOT NULL,
  base_branch   VARCHAR(255)  NOT NULL,
  base_sha      VARCHAR(64),
  worktree      VARCHAR(1024),
  session_id    VARCHAR(128),
  endpoints     CLOB          NOT NULL,
  token_ids     CLOB          NOT NULL,
  last_seq      BIGINT        NOT NULL,
  waiting       VARCHAR(16),
  error         VARCHAR(2000),
  pr_url        VARCHAR(1024),
  handoff       CLOB,
  created_at    TIMESTAMP     NOT NULL,
  updated_at    TIMESTAMP     NOT NULL,
  ended_at      TIMESTAMP,
  version       BIGINT        NOT NULL,
  mac           BLOB
);
CREATE INDEX development_run_created ON development_run (created_at);

CREATE TABLE development_run_item (
  run_id   VARCHAR(40)  NOT NULL REFERENCES development_run (id) ON DELETE CASCADE,
  item_id  VARCHAR(160) NOT NULL,
  seq      BIGINT       NOT NULL,
  position BIGINT       NOT NULL,
  kind     VARCHAR(16)  NOT NULL,
  payload  CLOB         NOT NULL,
  final    BOOLEAN      NOT NULL,
  at       TIMESTAMP    NOT NULL,
  PRIMARY KEY (run_id, item_id),
  UNIQUE (run_id, seq)
);
CREATE INDEX development_run_item_position ON development_run_item (run_id, position);
