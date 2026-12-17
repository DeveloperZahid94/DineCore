-- =============================================================================
-- V028: what the Migrations screen needs.
--   meta.repeatable_scripts   ledger of function and seed files. Until now the runner
--                             created it. "previous" holds the versions each file had
--                             before, so an older server can never put one back.
--   meta.migration_runs       who applied what, when, and what went wrong
-- No grants: only plat.migrations_state() reads them.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE IF NOT EXISTS meta.repeatable_scripts (
    path       text        PRIMARY KEY,
    checksum   text        NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE meta.repeatable_scripts ADD COLUMN previous text[] NOT NULL DEFAULT '{}';

CREATE TABLE meta.migration_runs (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    source      text        NOT NULL CHECK (source IN ('console', 'command')),
    actor       text        NOT NULL,
    started_at  timestamptz NOT NULL,
    duration_ms int         NOT NULL,
    applied     text[]      NOT NULL,
    failed_file text,
    error       text
);

INSERT INTO meta.schema_migrations (version, name) VALUES ('028', 'migration_history');
COMMIT;
