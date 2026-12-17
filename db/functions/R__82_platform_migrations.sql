-- =============================================================================
-- Platform console: migrations (V028) and database safety checks.
-- Repeatable. Run as dinecore_owner.
--   plat.migrations_state    what has been applied, and the latest runs
--   plat.migrations_log      audit entry for a run started from the console
--   plat.database_checks     proves the security rules still hold, e.g. after a migration
-- Nothing here can change the structure: the API's own connection stays execute-only.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION plat.migrations_state() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN jsonb_build_object(
        'migrations', (SELECT coalesce(jsonb_agg(jsonb_build_object('version', version, 'name', name, 'checksum', checksum, 'appliedAt', applied_at) ORDER BY version), '[]')
                         FROM meta.schema_migrations),
        'scripts', (SELECT coalesce(jsonb_agg(jsonb_build_object('path', path, 'checksum', checksum, 'previous', previous, 'appliedAt', applied_at)), '[]')
                      FROM meta.repeatable_scripts),
        'runs', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'source', source, 'actor', actor, 'startedAt', started_at, 'durationMs', duration_ms,
                                                              'applied', applied, 'failedFile', failed_file, 'error', error) ORDER BY started_at DESC), '[]')
                   FROM (SELECT * FROM meta.migration_runs ORDER BY started_at DESC LIMIT 20) r));
END $$;

CREATE OR REPLACE FUNCTION plat.migrations_log(p_event text, p_data jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    IF p_event NOT IN ('started', 'applied', 'failed') THEN RAISE EXCEPTION 'Unknown event' USING ERRCODE = 'DC400'; END IF;
    PERFORM plat._audit('platform.migrations_' || p_event, NULL, p_data);
END $$;

-- Each check lists what breaks the rule. An empty list is a pass.
CREATE OR REPLACE FUNCTION plat.database_checks() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_schemas oid[] := ARRAY(SELECT oid FROM pg_namespace WHERE nspname IN ('core', 'app', 'sys', 'plat', 'data', 'meta'));
BEGIN
    PERFORM plat._require_admin();
    RETURN (SELECT jsonb_agg(jsonb_build_object('name', c.name, 'ok', cardinality(c.found) = 0, 'found', to_jsonb(c.found[1:10])) ORDER BY c.n) FROM (VALUES
        (1, 'The app cannot read or change tables directly', ARRAY(
            SELECT k.oid::regclass::text FROM pg_class k WHERE k.relnamespace = ANY (v_schemas) AND k.relkind IN ('r', 'p', 'v', 'm')
               AND (has_table_privilege('dinecore_app', k.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
                    OR has_any_column_privilege('dinecore_app', k.oid, 'SELECT, INSERT, UPDATE')))),
        (2, 'Database logins have no special powers', ARRAY(
            SELECT r.rolname::text FROM pg_roles r WHERE r.rolname IN ('dinecore_owner', 'dinecore_exec', 'dinecore_sql', 'dinecore_app')
               AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb
                    OR r.rolname <> 'dinecore_owner' AND EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)))),
        (3, 'Every restaurant table keeps restaurants apart (row-level security)', ARRAY(
            SELECT k.relname::text FROM pg_class k WHERE k.relnamespace = 'core'::regnamespace AND k.relkind IN ('r', 'p')
               AND (NOT k.relrowsecurity OR k.relowner = 'dinecore_exec'::regrole)
               AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped))),
        (4, 'Internal functions are closed to the app and to everyone else', ARRAY(
            SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.pronamespace = ANY (v_schemas)
               AND (has_function_privilege('public', p.oid, 'EXECUTE')
                    OR (n.nspname IN ('core', 'data', 'meta') OR p.proname LIKE '\_%') AND has_function_privilege('dinecore_app', p.oid, 'EXECUTE')))),
        (5, 'Functions with extra rights cannot be redirected (fixed search path)', ARRAY(
            SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = ANY (v_schemas) AND p.prosecdef
               AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) x WHERE x LIKE 'search_path=%'))),
        (6, 'Restaurant functions obey row-level security', ARRAY(
            SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proowner <> 'dinecore_exec'::regrole)),
        (7, 'Protective triggers are on (audit log, fixed bills)', ARRAY(
            SELECT t.tgrelid::regclass::text || ': ' || t.tgname FROM pg_trigger t JOIN pg_class k ON k.oid = t.tgrelid
             WHERE k.relnamespace = 'core'::regnamespace AND t.tgenabled IN ('D', 'R'))),
        (8, 'Data rules and indexes are complete', ARRAY(
            SELECT i.indexrelid::regclass::text FROM pg_index i JOIN pg_class k ON k.oid = i.indrelid WHERE k.relnamespace = ANY (v_schemas) AND NOT i.indisvalid
            UNION ALL SELECT x.conrelid::regclass::text || ': ' || x.conname FROM pg_constraint x WHERE x.connamespace = ANY (v_schemas) AND NOT x.convalidated))
    ) AS c (n, name, found));
END $$;

COMMIT;
