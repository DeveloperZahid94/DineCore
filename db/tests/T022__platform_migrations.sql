-- =============================================================================
-- Migrations screen: the API role can look only as a platform admin, and can never
-- change the structure itself. Run AS THE API ROLE (dinecore_app). Leaves no data.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE a record; stmt text; pw text := '$argon2id$v=19$m=65536,t=3,p=4$t022';
BEGIN
    -- 1. No direct way to the ledger, and no way to change the structure.
    FOREACH stmt IN ARRAY ARRAY[
        'SELECT 1 FROM meta.schema_migrations',
        'SELECT 1 FROM meta.repeatable_scripts',
        'SELECT 1 FROM meta.migration_runs',
        'DELETE FROM meta.schema_migrations',
        'SET LOCAL ROLE dinecore_owner',
        'CREATE TABLE public.x (id int)',
        'CREATE TABLE core.x (id int)',
        'CREATE FUNCTION plat.x() RETURNS int LANGUAGE sql AS ''SELECT 1''',
        'ALTER TABLE core.users DISABLE ROW LEVEL SECURITY'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 1: allowed: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;

    -- 2. A restaurant owner is not a platform admin.
    SELECT * INTO a FROM sys.auth_register_tenant('T022 Grill', 't022-grill', 'USD', 'Tom', 'tom@t022.test', pw, 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    FOREACH stmt IN ARRAY ARRAY[
        'SELECT plat.migrations_state()',
        'SELECT plat.migrations_log(''applied'', ''{}'')',
        'SELECT plat.database_checks()'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 2: allowed: %', stmt;
        EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
        END;
    END LOOP;

    RAISE NOTICE 'T022: ALL CHECKS PASSED';
END $$;

ROLLBACK;
