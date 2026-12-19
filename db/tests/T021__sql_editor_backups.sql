-- =============================================================================
-- Platform SQL editor and backups: what the API role must NOT be able to do.
-- Run AS THE API ROLE (dinecore_app). Leaves no data. What a signed-in admin can
-- and cannot do is tested over HTTP in tools/e2e/api-flow.mjs.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; stmt text; missing text;
    pw text := '$argon2id$v=19$m=65536,t=3,p=4$t021';
BEGIN
    -- 1. The restricted role, its views and the raw runners are out of reach.
    FOREACH stmt IN ARRAY ARRAY[
        'SET LOCAL ROLE dinecore_sql',
        'SELECT data._read(''select 1'', 1)',
        'SELECT data._write(''delete from users where true'')',
        'SELECT 1 FROM data.users',
        'SELECT 1 FROM core.tenant_backups',
        'SELECT 1 FROM core.sql_changes',
        'SELECT plat._backup_doc(gen_random_uuid())',
        'SELECT plat._backup_store(gen_random_uuid(), true)'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 1: allowed: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;

    -- 2. A restaurant owner is not a platform admin: no SQL, no backups (own restaurant included).
    SELECT * INTO a FROM sys.auth_register_tenant('T021 Grill', 't021-grill', 'USD', 'Tia', 'tia@t021.test', pw, 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    FOREACH stmt IN ARRAY ARRAY[
        'SELECT plat.sql_tables()',
        'SELECT plat.sql_read(''select 1'', NULL)',
        'SELECT plat.sql_write(''delete from reviews where true'', NULL, NULL)',
        'SELECT plat.backups_overview()',
        'SELECT plat.backup_settings_save(true, 24, 3)',
        'SELECT plat.backup_doc(gen_random_uuid())',
        format('SELECT plat.backup_create(%L)', a.tenant_id),
        format('SELECT plat.tenant_backup_doc(%L)', a.tenant_id)
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 2: allowed: %', stmt;
        EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
        END;
    END LOOP;

    -- 3. The editor's role: reads views only, owns no table or view, creates nothing.
    IF has_schema_privilege('dinecore_sql', 'core', 'USAGE') OR has_schema_privilege('dinecore_sql', 'data', 'CREATE')
       OR has_schema_privilege('dinecore_sql', 'public', 'CREATE') OR has_schema_privilege('dinecore_sql', 'plat', 'USAGE') THEN
        RAISE EXCEPTION 'FAIL 3a: dinecore_sql reaches too many schemas';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class WHERE relowner = 'dinecore_sql'::regrole) THEN RAISE EXCEPTION 'FAIL 3b: dinecore_sql owns a table or view'; END IF;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'data'::regnamespace AND has_table_privilege('dinecore_sql', c.oid, 'INSERT, TRUNCATE')) THEN
        RAISE EXCEPTION 'FAIL 3c: dinecore_sql can insert or truncate';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'data'::regnamespace AND c.relname IN ('audit_logs', 'sql_changes', 'payments', 'payment_claims', 'bills', 'expenses', 'pay_slips', 'platform_admins')
                AND (has_any_column_privilege('dinecore_sql', c.oid, 'UPDATE') OR has_table_privilege('dinecore_sql', c.oid, 'DELETE'))) THEN
        RAISE EXCEPTION 'FAIL 3d: protected history is editable';
    END IF;

    -- 4. No secret in any view, and no table or column forgotten (touch R__80 after a migration that adds one).
    SELECT string_agg(attrelid::regclass || '.' || attname, ', ') INTO missing FROM pg_attribute
     WHERE attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'data'::regnamespace) AND attnum > 0
       AND attname ~ '(password_hash|token|secret_enc|_key_enc)' AND attname NOT IN ('token_id', 'qr_token_id');
    IF missing IS NOT NULL THEN RAISE EXCEPTION 'FAIL 4a: secret visible in the SQL editor: %', missing; END IF;
    SELECT string_agg(c.relname || '.' || k.attname, ', ') INTO missing
      FROM pg_class c JOIN pg_attribute k ON k.attrelid = c.oid AND k.attnum > 0 AND NOT k.attisdropped
     WHERE c.relnamespace = 'core'::regnamespace AND c.relkind = 'r'
       AND c.relname NOT IN ('refresh_tokens', 'password_reset_tokens', 'platform_sessions')
       AND k.attname NOT IN ('password_hash', 'token_hash', 'token', 'stop_token', 'secret_enc', 'mfa_secret_enc', 'doc')
       AND NOT EXISTS (SELECT 1 FROM pg_class v JOIN pg_attribute w ON w.attrelid = v.oid
                        WHERE v.relnamespace = 'data'::regnamespace AND v.relname = c.relname AND w.attname = k.attname);
    IF missing IS NOT NULL THEN RAISE EXCEPTION 'FAIL 4b: not in the SQL editor, touch R__80_platform_sql.sql: %', missing; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
