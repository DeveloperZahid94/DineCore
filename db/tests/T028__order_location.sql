-- =============================================================================
-- Ordering only at the restaurant (V034, R__40, R__41, R__30). Run AS THE API ROLE.
-- Leaves no data.
--   * off: a QR works anywhere, as before
--   * a phone clearly away is refused before the table opens (both modes)
--   * a phone inside orders as usual
--   * confirm: a phone without a location joins, its orders wait for a waiter;
--     sharing its location later, or a waiter confirming the table, lets it order
--   * strict: a phone without a location cannot join, nor order if it joined before
--   * only managers set it, within their branches; another restaurant cannot
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; v_ver int; v_hint text; v_ali uuid;
    v_cat uuid; v_dish uuid; v_area uuid; v_t uuid; v_qr text := 'qr28_' || replace(gen_random_uuid()::text, '-', '');
    -- The restaurant, a phone at the next table (~50 m), one across town (~3 km).
    c_lat numeric := 31.520400; c_lng numeric := 74.358700;
    near_lat numeric := 31.520800; near_lng numeric := 74.359000;
    far_lat numeric := 31.547400; far_lng numeric := 74.358700;
    item jsonb;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Geo Cafe', 'geo-cafe-t28', 'PKR', 'Ga', 'ga@t028.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'Asia/Karachi');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T28', 'other-t28', 'USD', 'Ob', 'ob@t028.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_t    := app.table_create(a.branch_id, v_area, 'G1', 4, v_qr);
    item   := jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1));

    -- 1. Settings: validation, and who may change them.
    r := app.branch_location_get(a.branch_id);
    IF r->>'mode' <> 'off' OR r->>'lat' IS NOT NULL OR (r->>'radiusM')::int <> 150 THEN RAISE EXCEPTION 'FAIL 1: defaults %', r; END IF;
    v_ver := (r->>'version')::int;
    BEGIN PERFORM app.branch_location_save(a.branch_id, v_ver, 'confirm', NULL, NULL, 150); RAISE EXCEPTION 'FAIL 2: on without a location';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.branch_location_save(a.branch_id, v_ver, 'confirm', c_lat, c_lng, 10); RAISE EXCEPTION 'FAIL 3: 10 m radius';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.branch_location_save(a.branch_id, v_ver, 'nearby', c_lat, c_lng, 150); RAISE EXCEPTION 'FAIL 4: unknown mode';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.branch_location_save(a.branch_id, v_ver, 'confirm', 0, 0, 150); RAISE EXCEPTION 'FAIL 5: 0,0 accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    r := app.staff_invite('ali@t028.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t28-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t28-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.branch_location_save(a.branch_id, v_ver, 'off', NULL, NULL, 150); RAISE EXCEPTION 'FAIL 6: waiter changed it';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.branch_location_get(a.branch_id); RAISE EXCEPTION 'FAIL 7: other restaurant read it';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.branch_location_save(a.branch_id, v_ver, 'off', NULL, NULL, 150); RAISE EXCEPTION 'FAIL 8: other restaurant changed it';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    -- 2. Off: works from anywhere, as before.
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
    IF sys.qr_resolve(v_qr)->>'locationCheck' <> 'off' THEN RAISE EXCEPTION 'FAIL 9: qr says %', sys.qr_resolve(v_qr); END IF;
    r := sys.guest_join(v_qr, sha256('t28-anywhere'), far_lat, far_lng, 10);
    IF r ? 'location' AND r->>'location' IS NOT NULL THEN RAISE EXCEPTION 'FAIL 10: off still checked %', r; END IF;

    -- 3. Confirm mode.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_ver := app.branch_location_save(a.branch_id, (app.branch_location_get(a.branch_id)->>'version')::int, 'confirm', c_lat, c_lng, 150);
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
    IF sys.qr_resolve(v_qr)->>'locationCheck' <> 'confirm' THEN RAISE EXCEPTION 'FAIL 11: qr does not ask for the location'; END IF;

    -- Away: refused, nothing written.
    BEGIN PERFORM sys.guest_join(v_qr, sha256('t28-home'), far_lat, far_lng, 15); RAISE EXCEPTION 'FAIL 12: joined from 3 km away';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT; END;
    IF v_hint <> 'not_at_restaurant' THEN RAISE EXCEPTION 'FAIL 13: hint %', v_hint; END IF;
    IF EXISTS (SELECT 1 FROM sys.guest_resolve(sha256('t28-home'))) THEN RAISE EXCEPTION 'FAIL 14: refused phone was registered'; END IF;

    -- Inside: orders go straight to the kitchen.
    r := sys.guest_join(v_qr, sha256('t28-inside'), near_lat, near_lng, 25);
    IF r->>'location' <> 'inside' THEN RAISE EXCEPTION 'FAIL 15: inside %', r; END IF;
    SELECT * INTO g FROM sys.guest_resolve(sha256('t28-inside'));
    PERFORM set_config('app.tenant_id', g.tenant_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_place_order(gen_random_uuid(), item, NULL);
    IF r->>'status' <> 'pending' THEN RAISE EXCEPTION 'FAIL 16: inside order %', r->>'status'; END IF;
    r := app.guest_session()->'location';
    IF r->>'check' <> 'confirm' OR r->>'here' <> 'inside' OR (r->>'waits')::boolean THEN RAISE EXCEPTION 'FAIL 17: inside session %', r; END IF;

    -- A vague network guess (5 km accuracy) counts as unknown: joins, its orders wait.
    PERFORM set_config('app.tenant_id', '', true);
    r := sys.guest_join(v_qr, sha256('t28-vague'), near_lat, near_lng, 5000);
    IF r->>'location' <> 'unknown' THEN RAISE EXCEPTION 'FAIL 18: vague location %', r; END IF;
    r := sys.guest_join(v_qr, sha256('t28-none'));
    IF r->>'location' <> 'unknown' THEN RAISE EXCEPTION 'FAIL 19: no location %', r; END IF;
    SELECT * INTO g FROM sys.guest_resolve(sha256('t28-none'));
    PERFORM set_config('app.tenant_id', g.tenant_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_place_order(gen_random_uuid(), item, NULL);
    IF r->>'status' <> 'awaiting_confirmation' THEN RAISE EXCEPTION 'FAIL 20: unknown phone not held: %', r->>'status'; END IF;
    IF NOT (app.guest_session()->'location'->>'waits')::boolean THEN RAISE EXCEPTION 'FAIL 21: app not told it waits'; END IF;

    -- It shares its location later: away is refused, inside lets it order directly.
    BEGIN PERFORM sys.guest_locate(sha256('t28-none'), far_lat, far_lng, 10); RAISE EXCEPTION 'FAIL 22: located away';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM sys.guest_locate(sha256('t28-none'), near_lat, near_lng, 3000); RAISE EXCEPTION 'FAIL 23: vague location accepted';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    IF sys.guest_locate(sha256('t28-none'), near_lat, near_lng, 20)->>'location' <> 'inside' THEN RAISE EXCEPTION 'FAIL 24: locate'; END IF;
    r := app.guest_place_order(gen_random_uuid(), item, NULL);
    IF r->>'status' <> 'pending' THEN RAISE EXCEPTION 'FAIL 25: after sharing location: %', r->>'status'; END IF;

    -- Staff vouching for the table releases held orders and lets every phone there order.
    SELECT * INTO g FROM sys.guest_resolve(sha256('t28-vague'));
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    r := app.guest_place_order(gen_random_uuid(), item, NULL);
    IF r->>'status' <> 'awaiting_confirmation' THEN RAISE EXCEPTION 'FAIL 26: vague phone not held'; END IF;
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.session_confirm(g.session_id);
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_place_order(gen_random_uuid(), item, NULL);
    IF r->>'status' <> 'pending' THEN RAISE EXCEPTION 'FAIL 27: after the waiter confirmed: %', r->>'status'; END IF;

    -- 4. Strict: no location, no table; a phone that joined earlier without one cannot order.
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.branch_location_save(a.branch_id, (app.branch_location_get(a.branch_id)->>'version')::int, 'strict', c_lat, c_lng, 150);
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.tenant_id', '', true);
    v_hint := NULL;
    BEGIN PERFORM sys.guest_join(v_qr, sha256('t28-strict')); RAISE EXCEPTION 'FAIL 28: strict let a phone in without a location';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT; END;
    IF v_hint <> 'location_needed' THEN RAISE EXCEPTION 'FAIL 29: hint %', v_hint; END IF;
    r := sys.guest_join(v_qr, sha256('t28-strict'), near_lat, near_lng, 30);
    IF r->>'location' <> 'inside' THEN RAISE EXCEPTION 'FAIL 30: strict inside %', r; END IF;
    -- New table session for the strict check on an old phone: use one that joined unknown.
    SELECT * INTO g FROM sys.guest_resolve(sha256('t28-vague'));
    PERFORM set_config('app.tenant_id', g.tenant_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    v_hint := NULL;
    BEGIN PERFORM app.guest_place_order(gen_random_uuid(), item, NULL); RAISE EXCEPTION 'FAIL 31: strict let an unknown phone order';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT; END;
    IF v_hint <> 'location_needed' THEN RAISE EXCEPTION 'FAIL 32: hint %', v_hint; END IF;

    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
