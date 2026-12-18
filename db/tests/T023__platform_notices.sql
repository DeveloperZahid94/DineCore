-- =============================================================================
-- Messages, pausing and maintenance: only a platform admin can create or end
-- them; a restaurant cannot read, change or lift its own pause.
-- Run AS THE API ROLE (dinecore_app). Leaves no data. The effect of a pause is
-- tested over HTTP in tools/e2e/api-flow.mjs.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE a record; stmt text; pw text := '$argon2id$v=19$m=65536,t=3,p=4$t023';
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('T023 Grill', 't023-grill', 'USD', 'Tam', 'tam@t023.test', pw, 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    FOREACH stmt IN ARRAY ARRAY[
        'SELECT 1 FROM core.platform_notices',
        'UPDATE core.platform_notices SET cancelled_at = now()',
        'DELETE FROM core.platform_notices',
        'SELECT plat._notices_purge()',
        format('SELECT core.service_stopped(%L)', a.tenant_id)
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 1: allowed: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;

    FOREACH stmt IN ARRAY ARRAY[
        'SELECT plat.notices_overview(15, 0)',
        format('SELECT plat.notice_create(%L, ''danger'', ''Stop'', NULL, NULL, now(), NULL, false)', a.tenant_id),
        'SELECT plat.notice_create(NULL, ''danger'', ''Stop'', NULL, NULL, now(), NULL, false)',
        'SELECT plat.notice_end(gen_random_uuid())'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 2: allowed: %', stmt;
        EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
        END;
    END LOOP;

    RAISE NOTICE 'T023: ALL CHECKS PASSED';
END $$;

ROLLBACK;
