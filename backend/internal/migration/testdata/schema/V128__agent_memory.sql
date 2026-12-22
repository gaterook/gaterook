-- Notes are retained across runs. Repository IDs identify the original folder, independently of task worktrees.
CREATE TABLE agent_memory (
  id             VARCHAR(36)  NOT NULL PRIMARY KEY,
  connection_id  VARCHAR(36)  NOT NULL,
  project        VARCHAR(160) NOT NULL,
  repository_id  VARCHAR(64)  NOT NULL,
  issue_key      VARCHAR(160) NOT NULL,
  run_id         VARCHAR(36)  NOT NULL,
  agent          VARCHAR(32)  NOT NULL,
  created_at     BIGINT       NOT NULL,
  note_text      TEXT         NOT NULL,
  mac            BLOB         NOT NULL
);
CREATE INDEX agent_memory_scope ON agent_memory(connection_id, project, repository_id, created_at DESC, id);
