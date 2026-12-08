-- The complete history is one signed value so deleting a failed attempt cannot expose an older pass.
CREATE TABLE development_verification (
    run_id TEXT PRIMARY KEY REFERENCES development_run(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    attempts TEXT NOT NULL,
    mac BLOB NOT NULL
);
