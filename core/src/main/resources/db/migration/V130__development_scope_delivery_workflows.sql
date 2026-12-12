-- The delivery workflows of a project or repository, in the person's own words: how an agent stages a reviewed revision
-- and how it requests production, as a JSON object {stage, prod}. Request staging and Request production send them
-- after GateRook's own instruction. Covered by the scope row MAC; a row without them keeps the MAC input it had before.
ALTER TABLE development_scope ADD COLUMN delivery_workflows TEXT;
