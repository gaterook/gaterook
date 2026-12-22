CREATE TABLE github_issue_workflow (
  connection_id VARCHAR(36) NOT NULL REFERENCES tracker_connection(id) ON DELETE CASCADE,
  issue_id BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('In progress', 'In Review')),
  mac BLOB NOT NULL,
  PRIMARY KEY (connection_id, issue_id)
);
