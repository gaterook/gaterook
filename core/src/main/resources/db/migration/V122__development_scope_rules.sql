-- The rules for agents of a project or repository: the rules tasks' retrospectives suggested and the person added, in
-- order, as a JSON list of {text, from, at}. Every new run on the project gets them at the end of its first message.
-- Covered by the scope row MAC; a row without rules keeps the MAC input it had before.
ALTER TABLE development_scope ADD COLUMN rules TEXT;
