-- ARCHITECTURE.md section 4 "Persistence and integrity": the row MAC of a plugin now covers its stored manifest, as a
-- connector module's has since V93. The registry publishes a plugin's tools with the default modes and risk of that
-- manifest and opens the hosts and TCP targets it lists without starting the plugin's host, so an edit of the column
-- in gateway.db must not verify. Rows written by an older version carry a MAC over every other field: the start that
-- applies this migration signs them again, once, with the manifest (LegacyRowSigning, PluginStore). After it, a row
-- whose MAC leaves the manifest out is refused like any row changed outside GateRook.
--
-- The schema itself stays as it is; the statement below only makes this a migration SQLite runs, and changes no row.
UPDATE plugin SET updated_at = updated_at WHERE 1 = 0;
