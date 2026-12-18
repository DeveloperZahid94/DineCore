-- =============================================================================
-- Deleting and restoring a restaurant (V035, R__84): what the API role must NOT
-- be able to do. Run AS THE API ROLE (dinecore_app). Leaves no data.
-- The full delete → restore round trip, as a platform admin, is tested over HTTP
-- in tools/e2e/api-flow.mjs.
--   * without a signed-in platform admin, nothing starts, finishes or restores
--     (a restaurant owner included)
--   * the internal helpers are out of reach
--   * the purge switch does not open the append-only tables to the app: payments,
--     the audit log and order events still cannot be deleted
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; stmt text;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Leaving Cafe', 'leaving-cafe-t30', 'PKR', 'La', 'la@t030.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');

    -- 1. No platform admin (not even the restaurant's owner): refused.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    FOREACH stmt IN ARRAY ARRAY[
        format('SELECT plat.tenant_delete_start(%L, %L)', a.tenant_id, 'Leaving Cafe'),
        format('SELECT plat.tenant_delete_file(%L, %L)', a.tenant_id, repeat('a', 64)),
        format('SELECT plat.tenant_delete_finish(%L, %L)', a.tenant_id, repeat('a', 64)),
        format('SELECT plat.tenant_delete_cancel(%L)', a.tenant_id),
        'SELECT plat.tenant_restore(''{"format":"dinecore-tenant-backup","version":2}'')'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 1: allowed without a platform admin: %', stmt;
        EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
        END;
    END LOOP;
    -- A made-up platform admin id is not an admin either.
    PERFORM set_config('app.platform_admin_id', gen_random_uuid()::text, true);
    BEGIN
        PERFORM plat.tenant_delete_start(a.tenant_id, 'Leaving Cafe');
        RAISE EXCEPTION 'FAIL 2: unknown platform admin started a delete';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    PERFORM set_config('app.platform_admin_id', '', true);
    -- Still there, untouched.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    IF (SELECT name FROM app.tenant_get()) IS DISTINCT FROM 'Leaving Cafe' THEN RAISE EXCEPTION 'FAIL 3: restaurant changed'; END IF;
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
END $$;

-- 2. Helpers and the trigger switch: the API role cannot use them.
DO $$
DECLARE stmt text;
BEGIN
    FOREACH stmt IN ARRAY ARRAY[
        'SELECT plat._backup_tables()',
        'SELECT plat._backup_row_count(gen_random_uuid())',
        'SELECT plat._tables_parents_first(ARRAY[''tenants''])'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 4: allowed: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;

    PERFORM set_config('dinecore.tenant_rewrite', (SELECT gen_random_uuid())::text, true);
    FOREACH stmt IN ARRAY ARRAY['DELETE FROM core.payments', 'DELETE FROM core.audit_logs', 'DELETE FROM core.order_events', 'DELETE FROM core.tenants'] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 5: allowed: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;
    -- The switch alone never satisfies the owner check (or the check is out of reach entirely).
    BEGIN
        IF core.tenant_rewrite_allowed(gen_random_uuid(), 'core.payments'::regclass) THEN
            RAISE EXCEPTION 'FAIL 6: the switch opened the guard for a non-owner';
        END IF;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
