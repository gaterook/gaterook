ALTER TABLE development_run ADD COLUMN turbo_concurrency INTEGER CHECK (turbo_concurrency BETWEEN 1 AND 25);
