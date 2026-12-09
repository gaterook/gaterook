-- A null override inherits the provider setting and preserves existing signed rows.
ALTER TABLE development_run ADD COLUMN ultra_mode BOOLEAN;
ALTER TABLE development_run ADD COLUMN fast_mode BOOLEAN;
