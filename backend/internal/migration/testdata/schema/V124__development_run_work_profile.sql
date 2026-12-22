-- A null profile preserves the MAC and behavior of an existing run.
ALTER TABLE development_run_pipeline ADD COLUMN work_profile VARCHAR(12);
ALTER TABLE development_run_pipeline ADD COLUMN policy_version INT;
ALTER TABLE development_run ADD COLUMN profile_policy BOOLEAN;
