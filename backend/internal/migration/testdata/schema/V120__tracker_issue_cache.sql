-- Store list summaries for the local Tasks page. Each scope retains its unfiltered list and its latest search.
CREATE TABLE tracker_issue_cache (
  connection_id      VARCHAR(36) NOT NULL REFERENCES tracker_connection (id) ON DELETE CASCADE,
  slot               VARCHAR(32) NOT NULL,
  generation         VARCHAR(36) NOT NULL,
  request_number     BIGINT NOT NULL,
  completed_request  BIGINT,
  connection_version BIGINT,
  query_hash         VARCHAR(64),
  list_sort          VARCHAR(16),
  next_hash          VARCHAR(64),
  synced_at          BIGINT,
  items              TEXT,
  mac                BLOB,
  PRIMARY KEY (connection_id, slot)
);
