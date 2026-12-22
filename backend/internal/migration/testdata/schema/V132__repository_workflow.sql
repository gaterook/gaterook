-- A repository's workflow notes: what to do when its work is ready for review, how to test it, how to deploy it to
-- staging and how to release it to production, as an agent or the person last wrote them. Keyed by the repository's
-- folder identity, so every project that uses the folder shares them. Each row carries a MAC over its fields and
-- version; a row that doesn't verify is left out.
CREATE TABLE repository_workflow (
  repository_id VARCHAR(64)  NOT NULL,
  kind          VARCHAR(8)   NOT NULL CHECK (kind IN ('review', 'test', 'stage', 'prod')),
  note_text     TEXT         NOT NULL,
  author        VARCHAR(8)   NOT NULL CHECK (author IN ('agent', 'person')),
  agent         VARCHAR(32),
  issue_key     VARCHAR(160),
  run_id        VARCHAR(36),
  updated_at    BIGINT       NOT NULL,
  version       BIGINT       NOT NULL,
  mac           BLOB         NOT NULL,
  PRIMARY KEY (repository_id, kind)
);
