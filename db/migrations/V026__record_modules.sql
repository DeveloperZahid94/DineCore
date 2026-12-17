-- =============================================================================
-- V026: bookkeeping only.
-- V025 (modules) did not record itself in meta.schema_migrations, so the runner
-- would try to apply it again on the next run and fail. Applied migrations are
-- never edited, so the missing entry is added here, in the same run as V025.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO meta.schema_migrations (version, name) VALUES ('025', 'modules')
ON CONFLICT (version) DO NOTHING;

INSERT INTO meta.schema_migrations (version, name) VALUES ('026', 'record_modules');
COMMIT;
