-- =============================================================================
-- V027: platform SQL editor + per-restaurant backups.
--   data.*                 one view per table, without secrets. The only thing the
--                          SQL editor's role (dinecore_sql) can reach.
--   core.sql_changes       every UPDATE / DELETE run in the editor, with the rows
--                          as they were before
--   core.backup_settings   one row: automatic backups on/off, how often, how many
--   core.tenant_backups    backups kept in the database
-- Platform tables: no grants (only definer functions read them).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dinecore_sql') THEN
        RAISE EXCEPTION 'Role dinecore_sql is missing. Run db/bootstrap/00_roles.sql again as superuser (Neon: node tools/deploy/neon-setup.mjs --add-sql-role).';
    END IF;
END $$;

CREATE SCHEMA data;
REVOKE ALL ON SCHEMA data FROM PUBLIC;
GRANT USAGE ON SCHEMA data TO dinecore_sql;

CREATE TABLE core.sql_changes (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    admin_id    uuid        NOT NULL REFERENCES core.platform_admins (id),
    scope_id    uuid,                                  -- restaurant chosen in the editor; NULL = all
    statement   text        NOT NULL,
    row_count   int         NOT NULL,
    rows_before jsonb       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE core.backup_settings (
    only_row    boolean     NOT NULL DEFAULT true PRIMARY KEY CHECK (only_row),
    enabled     boolean     NOT NULL DEFAULT false,
    every_hours int         NOT NULL DEFAULT 24 CHECK (every_hours BETWEEN 6 AND 720),
    keep        int         NOT NULL DEFAULT 3  CHECK (keep BETWEEN 1 AND 30),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO core.backup_settings DEFAULT VALUES;

CREATE TABLE core.tenant_backups (
    id         uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id  uuid        NOT NULL REFERENCES core.tenants (id),
    automatic  boolean     NOT NULL,
    row_count  int         NOT NULL,
    doc        text        NOT NULL,                   -- JSON; PostgreSQL compresses it
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tenant_backups_tenant_idx ON core.tenant_backups (tenant_id, created_at DESC);

ALTER TABLE core.sql_changes     ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.backup_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_backups  ENABLE ROW LEVEL SECURITY;

INSERT INTO meta.schema_migrations (version, name) VALUES ('027', 'sql_editor_backups');
COMMIT;
