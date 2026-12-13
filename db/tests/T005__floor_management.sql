-- =============================================================================
-- Table management: floor layout, merge / transfer / unmerge, moving orders
-- (with history), reservations, turnover analytics. Run AS THE API ROLE.
-- Leaves no data.
--   * a merged table's QR joins the main session; closing it frees the merged table
--   * transfers refuse busy tables; every move is recorded
--   * double bookings are refused
--   * another restaurant can never touch any of it
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; f jsonb; bill jsonb;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_qr1 text := 'qr5a_' || v_rand || 'abcd';
    v_qr2 text := 'qr5b_' || v_rand || 'abcd';
    v_qr3 text := 'qr5c_' || v_rand || 'abcd';
    v_qr4 text := 'qr5d_' || v_rand || 'abcd';
    v_qrb text := 'qr5x_' || v_rand || 'abcd';
    v_cat uuid; v_dish uuid; v_area uuid; v_t1 uuid; v_t2 uuid; v_t3 uuid; v_t4 uuid; v_tb uuid;
    v_s1 uuid; v_s2 uuid; v_s4 uuid; v_tmp uuid; v_staff_order uuid; v_item uuid;
    v_res jsonb; v_res2 jsonb; v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Floor Bistro', 'floor-bistro-t5', 'PKR', 'Fay', 'fay@t005.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T5', 'other-t5', 'USD', 'Bo', 'bo@t005.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');

    -- Other restaurant: one table of its own.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    v_tb := app.table_create(b.branch_id, app.area_create(b.branch_id, 'Hall', 1), 'B1', 2, v_qrb);

    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000', 'prepMinutes', 10))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_t1 := app.table_create(a.branch_id, v_area, 'T1', 4, v_qr1);
    v_t2 := app.table_create(a.branch_id, v_area, 'T2', 4, v_qr2);
    v_t3 := app.table_create(a.branch_id, v_area, 'T3', 8, v_qr3);
    v_t4 := app.table_create(a.branch_id, v_area, 'T4', 2, v_qr4);

    -- 1. Floor layout: positions and shapes; a stale version is refused.
    f := app.floor(a.branch_id);
    PERFORM app.floor_layout_save(a.branch_id, (
        SELECT jsonb_agg(jsonb_build_object('id', t->>'id', 'version', (t->>'version')::int, 'x', 25, 'y', 40, 'shape', 'round'))
        FROM jsonb_array_elements(f->'tables') t));
    IF (SELECT (t->>'posX')::numeric FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T1') <> 25
       OR (SELECT t->>'shape' FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T1') <> 'round' THEN
        RAISE EXCEPTION 'FAIL 1: layout not saved';
    END IF;
    BEGIN
        PERFORM app.floor_layout_save(a.branch_id, jsonb_build_array(jsonb_build_object('id', v_t1, 'version', 1, 'x', 5, 'y', 5)));
        RAISE EXCEPTION 'FAIL 2: stale layout accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;

    -- 2. Guests at T1 (phone), walk-in at T2 (waiter).
    PERFORM set_config('app.user_id', '', true);
    v_s1 := (sys.guest_join(v_qr1, sha256('t005-guest-1'))->>'sessionId')::uuid;
    SELECT * INTO g FROM sys.guest_resolve(sha256('t005-guest-1'));
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.staff_place_order(v_t2, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 2)), NULL);
    v_staff_order := (r->>'orderId')::uuid;
    SELECT (t->'session'->>'id')::uuid INTO v_s2 FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T2';

    -- 3. Merge T2 into T1: one session, one bill; T2's QR now joins T1's session.
    PERFORM app.table_merge(v_s1, v_t2, 'Party of eight');
    f := app.floor(a.branch_id);
    IF (SELECT t->'session' FROM jsonb_array_elements(f->'tables') t WHERE t->>'label' = 'T2') <> 'null'::jsonb
       OR app.order_get(v_staff_order)->>'sessionId' <> v_s1::text THEN
        RAISE EXCEPTION 'FAIL 3: T2''s session should fold into T1''s';
    END IF;
    IF (SELECT (t->'session'->>'activeOrders')::int FROM jsonb_array_elements(f->'tables') t WHERE t->>'label' = 'T1') <> 2 THEN
        RAISE EXCEPTION 'FAIL 4: orders not merged';
    END IF;
    IF (SELECT t->'linkedTo'->>'label' FROM jsonb_array_elements(f->'tables') t WHERE t->>'label' = 'T2') <> 'T1'
       OR (SELECT t->'session'->'linkedTables'->0->>'label' FROM jsonb_array_elements(f->'tables') t WHERE t->>'label' = 'T1') <> 'T2' THEN
        RAISE EXCEPTION 'FAIL 5: floor should show T2 merged into T1';
    END IF;
    r := sys.guest_join(v_qr2, sha256('t005-guest-2'));
    IF (r->>'sessionId')::uuid <> v_s1 OR r->>'tableLabel' <> 'T1' THEN RAISE EXCEPTION 'FAIL 6: merged QR should join T1 %', r; END IF;
    IF app.session_open(v_t2) <> v_s1 THEN RAISE EXCEPTION 'FAIL 7: waiter on T2 should reach T1''s session'; END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.order_get(v_staff_order)->'events') e WHERE e->>'note' LIKE 'Table T2 merged into table T1%') THEN
        RAISE EXCEPTION 'FAIL 8: order history should show the merge';
    END IF;
    BEGIN PERFORM app.table_merge(v_s1, v_t2, NULL); RAISE EXCEPTION 'FAIL 9: merged twice';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 4. Transfer the party to T3; a busy table is refused.
    v_s4 := app.session_open(v_t4);
    BEGIN PERFORM app.table_transfer(v_s1, v_t4, NULL); RAISE EXCEPTION 'FAIL 10: transferred onto a busy table';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    PERFORM app.table_transfer(v_s1, v_t3, 'Needs a bigger table');
    f := app.floor(a.branch_id);
    IF (SELECT t->'session'->>'id' FROM jsonb_array_elements(f->'tables') t WHERE t->>'label' = 'T3') <> v_s1::text
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(f->'tables') t WHERE t->>'label' IN ('T1', 'T2')
                  AND (t->'session' <> 'null'::jsonb OR t->'linkedTo' <> 'null'::jsonb)) THEN
        RAISE EXCEPTION 'FAIL 11: transfer should free T1 and T2';
    END IF;
    IF app.order_get(v_staff_order)->>'tableLabel' <> 'T3' THEN RAISE EXCEPTION 'FAIL 12: orders should follow the party'; END IF;

    -- 5. Move one order to T4: its own session/bill, with history.
    IF app.order_move(v_staff_order, v_t4, 'Wrong table') <> v_s4 THEN RAISE EXCEPTION 'FAIL 13: order should join T4'; END IF;
    IF app.order_get(v_staff_order)->>'sessionId' <> v_s4::text THEN RAISE EXCEPTION 'FAIL 14: order not moved'; END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.order_get(v_staff_order)->'events') e
                    WHERE e->>'note' = 'Moved from table T3 to table T4 — Wrong table') THEN
        RAISE EXCEPTION 'FAIL 15: order history should show the move';
    END IF;
    -- Moving to a free table opens it; moving back leaves T1 open and empty.
    v_tmp := app.order_move(v_staff_order, v_t1, NULL);
    IF v_tmp IS NULL OR v_tmp = v_s4 THEN RAISE EXCEPTION 'FAIL 16: moving to a free table should open it'; END IF;
    PERFORM app.order_move(v_staff_order, v_t4, NULL);
    IF (SELECT count(*) FROM jsonb_array_elements(app.table_moves_list(a.branch_id, NULL)) m) <> 5 THEN
        RAISE EXCEPTION 'FAIL 17: every move should be listed %', app.table_moves_list(a.branch_id, NULL);
    END IF;
    BEGIN PERFORM app.order_move(v_staff_order, v_t4, NULL); RAISE EXCEPTION 'FAIL 18: moved onto its own table';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 6. Merge the empty T1 into T4, then split T2-style unmerge works too.
    PERFORM app.table_merge(v_s4, v_t1, NULL);
    PERFORM app.table_merge(v_s4, v_t2, NULL);
    PERFORM app.table_unmerge(v_t2, 'Guests left');
    IF (SELECT t->'linkedTo' FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T2') <> 'null'::jsonb THEN
        RAISE EXCEPTION 'FAIL 19: unmerge should free T2';
    END IF;
    BEGIN PERFORM app.table_unmerge(v_t2, NULL); RAISE EXCEPTION 'FAIL 20: unmerged twice';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    -- 7. Reservations: no double booking; seating opens the table.
    v_res := app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object(
        'guestName', 'Ayesha', 'guestPhone', '0300 0000000', 'partySize', 3, 'startsAt', now() + interval '1 hour', 'tableId', v_t2));
    BEGIN
        PERFORM app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object(
            'guestName', 'Bilal', 'partySize', 2, 'startsAt', now() + interval '90 minutes', 'tableId', v_t2));
        RAISE EXCEPTION 'FAIL 21: double booking accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    IF (SELECT t->'reservation'->>'guestName' FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T2') <> 'Ayesha' THEN
        RAISE EXCEPTION 'FAIL 22: floor should show the booking';
    END IF;
    v_res2 := app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object('guestName', 'Walk-in later', 'partySize', 2, 'startsAt', now() + interval '2 hours'));
    v_res2 := app.reservation_set_status((v_res2->>'id')::uuid, (v_res2->>'version')::int, 'cancelled');
    IF v_res2->>'status' <> 'cancelled' THEN RAISE EXCEPTION 'FAIL 23: cancel'; END IF;
    BEGIN PERFORM app.reservation_seat((v_res2->>'id')::uuid, v_t2); RAISE EXCEPTION 'FAIL 24: seated a cancelled booking';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    v_tmp := app.reservation_seat((v_res->>'id')::uuid, NULL);
    IF (SELECT (t->'session'->>'partySize')::int FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T2') <> 3
       OR (SELECT x->>'status' FROM jsonb_array_elements(app.reservations_list(a.branch_id, NULL)->'items') x WHERE x->>'id' = v_res->>'id') <> 'seated' THEN
        RAISE EXCEPTION 'FAIL 25: seating should open T2 for the booking';
    END IF;
    IF jsonb_array_length(app.reservations_list(a.branch_id, NULL)->'items') <> 2 THEN RAISE EXCEPTION 'FAIL 26: list'; END IF;
    IF app.audit_list(200, NULL)::text LIKE '%0300 0000000%' THEN
        RAISE EXCEPTION 'FAIL 27: phone numbers must not reach the audit log';
    END IF;

    -- 8. Another restaurant can touch none of it.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.table_transfer(v_s4, v_tb, NULL); RAISE EXCEPTION 'FAIL 28: cross-tenant transfer';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.table_merge(v_s4, v_tb, NULL); RAISE EXCEPTION 'FAIL 29: cross-tenant merge';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.table_unmerge(v_t1, NULL); RAISE EXCEPTION 'FAIL 30: cross-tenant unmerge';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.order_move(v_staff_order, v_tb, NULL); RAISE EXCEPTION 'FAIL 31: cross-tenant order move';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.floor_layout_save(a.branch_id, '[]'); RAISE EXCEPTION 'FAIL 32: cross-tenant layout';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.reservations_list(a.branch_id, NULL); RAISE EXCEPTION 'FAIL 33: cross-tenant reservations';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.reservation_set_status((v_res->>'id')::uuid, 1, 'cancelled'); RAISE EXCEPTION 'FAIL 34: cross-tenant cancel';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object('guestName', 'X', 'partySize', 2, 'startsAt', now()));
          RAISE EXCEPTION 'FAIL 35: cross-tenant booking';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.table_moves_list(a.branch_id, NULL); RAISE EXCEPTION 'FAIL 36: cross-tenant history';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_tables(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 37: cross-tenant report';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    -- 9. Serve, pay and close T4: merged T1 is freed; the turn shows in analytics.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    FOR v_item IN SELECT (x->>'id')::uuid FROM jsonb_array_elements(app.order_get(v_staff_order)->'items') x LOOP
        PERFORM app.order_item_set_status(v_item, 'preparing');
        PERFORM app.order_item_set_status(v_item, 'ready');
    END LOOP;
    PERFORM app.order_serve(v_staff_order);
    bill := app.bill_generate(v_s4);
    PERFORM app.payment_record((bill->>'id')::uuid, bill->>'total', bill->>'total', gen_random_uuid());
    PERFORM app.session_close(v_s4);
    IF (SELECT t->'linkedTo' FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T1') <> 'null'::jsonb THEN
        RAISE EXCEPTION 'FAIL 38: closing should free merged tables';
    END IF;
    r := app.report_tables(a.branch_id, v_today, v_today);
    IF (r->>'turns')::int <> 1 OR (r->'moves'->>'merge')::int <> 3 OR (r->'moves'->>'order_move')::int <> 3
       OR (r->'moves'->>'transfer')::int <> 1 OR (r->'moves'->>'split')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 39: report %', r;
    END IF;
    IF (SELECT (x->>'turns')::int FROM jsonb_array_elements(r->'byTable') x WHERE x->>'label' = 'T4') <> 1 THEN
        RAISE EXCEPTION 'FAIL 40: per-table turns %', r->'byTable';
    END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
