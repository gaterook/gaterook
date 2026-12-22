-- Immutable worktree and base for each repository under a shared run workspace.
ALTER TABLE development_run ADD COLUMN repositories TEXT;
