-- =============================================================================
-- Waiters see only their own tables. Run AS THE API ROLE. Leaves no data.
--   * orders, calls and the floor show their tables (and free / nobody's
--     tables); another waiter's table is only "busy"
--   * reading or acting on another waiter's table is refused
--   * managers and owners still see everything; other restaurants nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g1 record; g2 record; r jsonb; v_ali uuid; v_sara uuid; v_cat uuid; v_dish uuid; v_area uuid;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_ali_table text; v_sara_table text; v_sara_order uuid; v_sara_call uuid;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Scope Cafe', 'scope-cafe-t17', 'PKR', 'Sc', 'sc@t017.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T17', 'other-t17', 'USD', 'Ob', 'ob@t017.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    PERFORM app.table_create(a.branch_id, v_area, 'T1', 4, 'qr17a_' || v_rand || 'ab');
    PERFORM app.table_create(a.branch_id, v_area, 'T2', 4, 'qr17b_' || v_rand || 'ab');
    PERFORM app.table_create(a.branch_id, v_area, 'T3', 4, 'qr17c_' || v_rand || 'ab');
    v_ali := (app.staff_invite('ali@t017.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t17-a'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t17-a'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    v_sara := (app.staff_invite('sara@t017.test', 'Sara Khan', 'waiter', ARRAY[a.branch_id], sha256('t17-s'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t17-s'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM set_config('app.user_id', v_ali::text, true);  PERFORM app.shift_start(a.branch_id);
    PERFORM set_config('app.user_id', v_sara::text, true); PERFORM app.shift_start(a.branch_id);

    -- Two tables open (one each), each orders and calls.
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join('qr17a_' || v_rand || 'ab', sha256('t17-g1'));
    PERFORM sys.guest_join('qr17b_' || v_rand || 'ab', sha256('t17-g2'));
    SELECT * INTO g1 FROM sys.guest_resolve(sha256('t17-g1'));
    SELECT * INTO g2 FROM sys.guest_resolve(sha256('t17-g2'));
    FOR r IN SELECT jsonb_build_object('s', x.session_id, 'g', x.guest_id) FROM (VALUES (g1.session_id, g1.guest_id), (g2.session_id, g2.guest_id)) x(session_id, guest_id) LOOP
        PERFORM set_config('app.session_id', r->>'s', true);
        PERFORM set_config('app.guest_id', r->>'g', true);
        PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
        PERFORM app.guest_request('waiter', 'Hello');
    END LOOP;
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.guest_id', '', true);

    PERFORM set_config('app.user_id', a.user_id::text, true);
    SELECT t->>'label' INTO v_ali_table FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE (t->'session'->>'waiterId')::uuid = v_ali;
    SELECT t->>'label' INTO v_sara_table FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE (t->'session'->>'waiterId')::uuid = v_sara;
    IF v_ali_table IS NULL OR v_sara_table IS NULL THEN RAISE EXCEPTION 'FAIL 1: one table each expected'; END IF;
    SELECT (o->>'id')::uuid INTO v_sara_order FROM jsonb_array_elements(app.orders_list(a.branch_id, 'active')) o WHERE o->>'tableLabel' = v_sara_table;
    SELECT (q->>'id')::uuid INTO v_sara_call FROM jsonb_array_elements(app.service_requests_list(a.branch_id)) q WHERE q->>'tableLabel' = v_sara_table;
    -- The owner sees both.
    IF jsonb_array_length(app.orders_list(a.branch_id, 'active')) <> 2 OR jsonb_array_length(app.service_requests_list(a.branch_id)) <> 2 THEN
        RAISE EXCEPTION 'FAIL 2: owner should see everything';
    END IF;

    -- 1. Ali sees only his own table's orders and calls.
    PERFORM set_config('app.user_id', v_ali::text, true);
    r := app.orders_list(a.branch_id, 'active');
    IF jsonb_array_length(r) <> 1 OR r->0->>'tableLabel' <> v_ali_table THEN RAISE EXCEPTION 'FAIL 3: orders %', r; END IF;
    IF (app.orders_page(a.branch_id, 'all', NULL, 50, 0)->>'total')::int <> 1 THEN RAISE EXCEPTION 'FAIL 4: paged orders'; END IF;
    r := app.orders_page(a.branch_id, 'all', NULL, 50, 0, 'waiting');
    IF (r->>'total')::int <> 1 OR (r->'counts'->>'all')::int <> 1 OR (r->'counts'->>'waiting')::int <> 1
       OR (app.orders_page(a.branch_id, 'all', NULL, 50, 0, 'ready')->>'total')::int <> 0 THEN
        RAISE EXCEPTION 'FAIL 4b: status filter %', r - 'items';
    END IF;
    r := app.service_requests_list(a.branch_id);
    IF jsonb_array_length(r) <> 1 OR r->0->>'tableLabel' <> v_ali_table THEN RAISE EXCEPTION 'FAIL 5: calls %', r; END IF;

    -- 2. On the floor Sara's table is just busy; free tables stay visible.
    r := app.floor(a.branch_id);
    IF (SELECT t->'session' FROM jsonb_array_elements(r->'tables') t WHERE t->>'label' = v_sara_table) <> 'null'::jsonb
       OR NOT (SELECT (t->>'otherWaiter')::boolean FROM jsonb_array_elements(r->'tables') t WHERE t->>'label' = v_sara_table)
       OR (SELECT t->'session' FROM jsonb_array_elements(r->'tables') t WHERE t->>'label' = v_ali_table) = 'null'::jsonb
       OR (SELECT (t->>'otherWaiter')::boolean FROM jsonb_array_elements(r->'tables') t WHERE t->>'label' = 'T3') THEN
        RAISE EXCEPTION 'FAIL 6: floor';
    END IF;
    IF jsonb_array_length(app.service_board(a.branch_id)->'staff') <> 1 THEN RAISE EXCEPTION 'FAIL 7: board should show only Ali'; END IF;

    -- 3. Nothing can be done to Sara's table.
    BEGIN PERFORM app.order_get(v_sara_order); RAISE EXCEPTION 'FAIL 8: read another waiter''s order';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.order_cancel(v_sara_order, 'Not mine'); RAISE EXCEPTION 'FAIL 9: cancelled another waiter''s order';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.order_serve(v_sara_order); RAISE EXCEPTION 'FAIL 10: served another waiter''s order';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.service_request_update(v_sara_call, 'acknowledged'); RAISE EXCEPTION 'FAIL 11: answered another waiter''s call';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN
        PERFORM app.staff_place_order((SELECT id FROM jsonb_to_recordset(app.floor(a.branch_id)->'tables') AS t(id uuid, label text) WHERE label = v_sara_table),
                                      gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
        RAISE EXCEPTION 'FAIL 12: ordered on another waiter''s table';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 4. Another restaurant sees nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.orders_list(a.branch_id, 'active'); RAISE EXCEPTION 'FAIL 13: cross-tenant orders';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.orders_list(b.branch_id, 'all')) <> 0 THEN RAISE EXCEPTION 'FAIL 14: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
