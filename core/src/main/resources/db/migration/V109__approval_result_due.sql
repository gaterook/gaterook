-- forgetResults looks up executed results past their hour every minute: without an index it read the whole table.
CREATE INDEX approval_result_due ON approval (result_expires_at) WHERE result_expires_at IS NOT NULL;
