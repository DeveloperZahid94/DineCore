-- =============================================================================
-- Modules (V025). Run AS THE API ROLE. Leaves no data.
--   * the catalog and the per-plan / per-tenant settings are unreachable for
--     the API role; changing them needs a real platform admin
--   * a new restaurant has every module (the free trial includes all of them)
--   * app.my_modules answers for the caller's own restaurant only
-- Turning modules off (and the permission refusal that follows) is covered
-- end-to-end in tools/e2e/api-flow.mjs, which signs in a real platform admin.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE a record; b record; v jsonb;
BEGIN
    -- 1. Platform tables and setters are out of reach.
    BEGIN PERFORM 1 FROM core.app_modules LIMIT 1; RAISE EXCEPTION 'FAIL 1a: app_modules readable';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM plat._tenant_modules_doc(gen_random_uuid()); RAISE EXCEPTION 'FAIL 1b: internal doc callable';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM plat.plan_set_modules('starter', '{}'); RAISE EXCEPTION 'FAIL 1c: plan modules without an admin';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL; END;
    BEGIN PERFORM plat.tenant_set_modules(gen_random_uuid(), '{}'); RAISE EXCEPTION 'FAIL 1d: tenant modules without an admin';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL; END;
    BEGIN PERFORM core.tenant_module_on(gen_random_uuid(), 'payroll'); RAISE EXCEPTION 'FAIL 1e: core helper callable by the API';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;

    -- 2. A new restaurant has everything; my_modules needs a signed-in tenant.
    BEGIN PERFORM app.my_modules(); RAISE EXCEPTION 'FAIL 2a: my_modules without a tenant';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL; END;
    SELECT * INTO a FROM sys.auth_register_tenant('Modules Cafe', 'modules-cafe-t20', 'PKR', 'Mo', 'mo@t020.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T20', 'other-t20', 'USD', 'Ob', 'ob@t020.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v := app.my_modules();
    IF NOT (v ? 'payroll' AND v ? 'expenses' AND v ? 'games' AND v ? 'ordering') THEN RAISE EXCEPTION 'FAIL 2b: modules %', v; END IF;
    PERFORM app.payroll_overview(a.branch_id, extract(year FROM now())::int);   -- payroll.manage works with the module on

    -- 3. Another restaurant's caller gets its own answer, and still cannot reach the first one's payroll.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    IF NOT app.my_modules() ? 'payroll' THEN RAISE EXCEPTION 'FAIL 3a: own modules'; END IF;
    BEGIN PERFORM app.payroll_overview(a.branch_id, extract(year FROM now())::int); RAISE EXCEPTION 'FAIL 3b: cross-tenant';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
