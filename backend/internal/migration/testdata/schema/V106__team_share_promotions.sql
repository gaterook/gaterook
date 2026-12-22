-- An earlier request to demote someone cannot undo a newer role grant for the same person.
ALTER TABLE team_share ADD COLUMN last_promotions TEXT;
