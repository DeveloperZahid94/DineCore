-- =============================================================================
-- V001 — Foundation: migration ledger, schemas, privileges, context helpers.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE SCHEMA IF NOT EXISTS meta;
CREATE TABLE IF NOT EXISTS meta.schema_migrations (
    version     text        PRIMARY KEY,
    name        text        NOT NULL,
    checksum    text,
    applied_at  timestamptz NOT NULL DEFAULT now()
);

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '001') THEN
        RAISE EXCEPTION 'Migration V001 is already applied';
    END IF;
END $$;


-- core: tables (no direct access for the API)
-- app : tenant-scoped functions, owned by dinecore_exec, RLS-enforced
-- sys : pre-authentication / system functions, owned by dinecore_owner
CREATE SCHEMA core;
CREATE SCHEMA app;
CREATE SCHEMA sys;
REVOKE ALL ON SCHEMA core, app, sys, meta FROM PUBLIC;

GRANT USAGE ON SCHEMA core TO dinecore_exec;
GRANT USAGE, CREATE ON SCHEMA app TO dinecore_exec;
GRANT USAGE ON SCHEMA app, sys TO dinecore_app;

-- Functions are executable by PUBLIC by default in PostgreSQL. Turn that off,
-- then grant the API role execute on `app` and `sys` functions only.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE dinecore_exec REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE dinecore_exec IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO dinecore_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA sys GRANT EXECUTE ON FUNCTIONS TO dinecore_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT EXECUTE ON FUNCTIONS TO dinecore_exec;

-- -----------------------------------------------------------------------------
-- Request context. The API sets these per transaction from the VERIFIED token:
--   SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true);
-- -----------------------------------------------------------------------------
CREATE FUNCTION core.ctx_tenant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION core.ctx_user_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION core.ctx_request_id() RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.request_id', true), '') $$;

CREATE FUNCTION core.ctx_ip() RETURNS inet
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.ip', true), '')::inet $$;

-- Error codes raised by functions; the API maps them to HTTP statuses:
--   DC400 validation  DC401 unauthenticated  DC403 forbidden
--   DC404 not found   DC409 conflict         DC422 business rule  DC423 locked
CREATE FUNCTION core.require_tenant() RETURNS uuid
LANGUAGE plpgsql STABLE
AS $$
DECLARE v uuid := core.ctx_tenant_id();
BEGIN
    IF v IS NULL THEN
        RAISE EXCEPTION 'No tenant context' USING ERRCODE = 'DC401';
    END IF;
    RETURN v;
END $$;

CREATE FUNCTION core.require_user() RETURNS uuid
LANGUAGE plpgsql STABLE
AS $$
DECLARE v uuid := core.ctx_user_id();
BEGIN
    IF v IS NULL THEN
        RAISE EXCEPTION 'No user context' USING ERRCODE = 'DC401';
    END IF;
    RETURN v;
END $$;

-- Generic trigger: maintain updated_at and the optimistic-concurrency version.
CREATE FUNCTION core.tg_touch() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := now();
    NEW.version    := OLD.version + 1;
    RETURN NEW;
END $$;

-- Generic trigger: forbid UPDATE/DELETE on append-only tables (audit, ledger).
CREATE FUNCTION core.tg_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'DC403';
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('001', 'foundation');
COMMIT;
