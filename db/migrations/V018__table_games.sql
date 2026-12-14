-- =============================================================================
-- V018 — "Play while you wait": guests at a table may open small games after
-- ordering. Off by default; switched on per table by the manager.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '018') THEN
        RAISE EXCEPTION 'Migration V018 is already applied';
    END IF;
END $$;

ALTER TABLE core.tables ADD COLUMN games_allowed boolean NOT NULL DEFAULT false;

INSERT INTO meta.schema_migrations (version, name) VALUES ('018', 'table_games');
COMMIT;
