-- =============================================================================
-- Pages and planned shift per person (V038, core.page_allows, app.staff_set_access).
-- Run AS THE API ROLE (dinecore_app). Leaves no data.
--   * chosen pages narrow what the database lets someone do, at once
--   * a page never gives more than the role has
--   * "always kept" permissions (branch, menu) survive with no pages at all
--   * nobody changes their own pages; another restaurant cannot touch them
--   * bad pages / half a shift are refused; the shift is listed
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; v_admin uuid; v_waiter uuid; v int; s jsonb;
    pw text := '$argon2id$v=19$m=65536,t=3,p=4$t032';
    stmt text; denied text[]; names text[]; stmts text[];
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('T032 Grill', 't032-grill', 'USD', 'Ola', 'ola@t032.test', pw, 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('T032 Other', 't032-other', 'USD', 'Bo', 'bo@t032.test', pw, 'Main', 'UTC');

    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.staff_invite('adm@t032.test', 'Adam Admin', 'admin', ARRAY[a.branch_id], sha256('t032-adm'), now() + interval '1 day');
    v_admin := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t032-adm'), pw);
    r := app.staff_invite('wai@t032.test', 'Wendy Waiter', 'waiter', ARRAY[a.branch_id], sha256('t032-wai'), now() + interval '1 day');
    v_waiter := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t032-wai'), pw);

    -- Probes, each gated by one permission:
    --   dashboard report.read | kitchen_board kitchen.operate | orders_list order.read | tax_settings_get tenant.manage
    --   menu_admin_get menu.read | branch_list branch.read | floor table.read | staff_list staff.read
    names := ARRAY['dashboard', 'kitchen', 'orders', 'settings', 'menu', 'branches', 'floor', 'staff'];
    stmts := ARRAY[format('SELECT app.dashboard(%L)', a.branch_id), format('SELECT app.kitchen_board(%L)', a.branch_id),
                   format('SELECT app.orders_list(%L)', a.branch_id), 'SELECT app.tax_settings_get()',
                   'SELECT app.menu_admin_get()', 'SELECT app.branch_list()',
                   format('SELECT app.floor(%L)', a.branch_id), 'SELECT app.staff_list()'];

    -- 1. Before any choice (NULL) the admin has everything the role gives.
    PERFORM set_config('app.user_id', v_admin::text, true);
    denied := '{}';
    FOR i IN 1 .. cardinality(stmts) LOOP
        BEGIN EXECUTE stmts[i]; EXCEPTION WHEN SQLSTATE 'DC403' THEN denied := denied || names[i]; END;
    END LOOP;
    IF denied <> '{}' THEN RAISE EXCEPTION 'FAIL 1: no pages chosen should mean the whole role, refused %', denied; END IF;

    -- 2. The owner gives the admin the Kitchen page only, and sets a night shift.
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v := app.staff_set_access(v_admin, ARRAY['kitchen'], 'night', '20:00', '04:00');
    PERFORM set_config('app.user_id', v_admin::text, true);
    denied := '{}';
    FOR i IN 1 .. cardinality(stmts) LOOP
        BEGIN EXECUTE stmts[i]; EXCEPTION WHEN SQLSTATE 'DC403' THEN denied := denied || names[i]; END;
    END LOOP;
    -- Kitchen (and the orders it reads), the menu and branches still work; the rest is refused.
    IF denied <> ARRAY['dashboard', 'settings', 'floor', 'staff'] THEN
        RAISE EXCEPTION 'FAIL 2: with only the Kitchen page, refused % (expected dashboard, settings, floor, staff)', denied;
    END IF;

    -- 3. A page never adds to the role: a waiter given Reports still cannot read them.
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.staff_set_access(v_waiter, ARRAY['reports', 'floor'], NULL, NULL, NULL);
    PERFORM set_config('app.user_id', v_waiter::text, true);
    BEGIN
        PERFORM app.dashboard(a.branch_id);
        RAISE EXCEPTION 'FAIL 3a: a page gave more than the role';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM app.floor(a.branch_id);   -- 3b: the Floor page works

    -- 4. Listed with the shift; an empty choice leaves only "My dashboard".
    PERFORM set_config('app.user_id', a.user_id::text, true);
    SELECT x INTO s FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'id' = v_admin::text;
    IF s->'pages' <> '["kitchen"]' OR s->'shift' <> '{"code": "night", "starts": "20:00", "ends": "04:00"}' THEN
        RAISE EXCEPTION 'FAIL 4a: listed as %', s;
    END IF;
    PERFORM app.staff_set_access(v_waiter, '{}', NULL, NULL, NULL);
    PERFORM set_config('app.user_id', v_waiter::text, true);
    BEGIN
        PERFORM app.floor(a.branch_id);
        RAISE EXCEPTION 'FAIL 4b: no pages still allowed the floor';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM app.menu_admin_get();     -- 4c: reading the menu is always kept

    -- 5. Nobody narrows or widens their own pages (the owner stays unrestricted).
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.staff_set_access(a.user_id, ARRAY['kitchen'], 'day', '09:00', '21:00');
    IF (SELECT x->'pages' FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'id' = a.user_id::text) <> 'null'::jsonb THEN
        RAISE EXCEPTION 'FAIL 5: own pages changed';
    END IF;

    -- 6. Bad input is refused.
    BEGIN
        PERFORM app.staff_set_access(v_waiter, ARRAY['secret-admin'], NULL, NULL, NULL);
        RAISE EXCEPTION 'FAIL 6a: unknown page accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN
        PERFORM app.staff_set_access(v_waiter, '{}', 'morning', '07:00', NULL);
        RAISE EXCEPTION 'FAIL 6b: half a shift accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- 7. Another restaurant cannot see or change them.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN
        PERFORM app.staff_set_access(v_admin, NULL, NULL, NULL, NULL);
        RAISE EXCEPTION 'FAIL 7: another restaurant changed our staff';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    -- 8. Pages cannot be written or the check bypassed directly.
    FOREACH stmt IN ARRAY ARRAY[
        format('UPDATE core.users SET pages = NULL WHERE id = %L', v_admin),
        'SELECT core.page_allows(NULL, ''report.read'')'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 8: allowed: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;

    RAISE NOTICE 'T032: ALL CHECKS PASSED';
END $$;

ROLLBACK;
