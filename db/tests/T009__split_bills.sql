-- =============================================================================
-- Split bills. Run AS THE API ROLE. Leaves no data.
--   * only on tables that allow it (set when the table is created / edited)
--   * parts always add up to the total exactly; per-phone split with shared dishes
--   * paying part by part; locked once money is taken; the bill is paid when all parts are
--   * another restaurant can touch none of it
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g1 record; g2 record; r jsonb; bill jsonb; d jsonb; v_item uuid; o record;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_qr_split text := 'qr9s_' || v_rand || 'abcd';
    v_qr_plain text := 'qr9p_' || v_rand || 'abcd';
    v_cat uuid; v_karahi uuid; v_naan uuid; v_area uuid; v_t_split uuid; v_t_plain uuid; v_session uuid; v_bill uuid;
    v_part1 uuid; v_part2 uuid;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Split Cafe', 'split-cafe-t9', 'PKR', 'Si', 'si@t009.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T9', 'other-t9', 'USD', 'Bo', 'bo@t009.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    -- 5% service + 16% GST on everything: totals with paisa, to prove the rounding.
    PERFORM app.tax_settings_save((app.tax_settings_get()->>'version')::int, false, NULL, NULL,
        '[{"name":"Service","kind":"charge","rate":"5"},{"name":"GST","kind":"tax","rate":"16","appliesToCharges":true}]'::jsonb);
    v_cat    := app.category_create('Mains', NULL, 1);
    v_karahi := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1333'))->>'id')::uuid;
    v_naan   := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Naan', 'basePrice', '101'))->>'id')::uuid;
    v_area   := app.area_create(a.branch_id, 'Hall', 1);
    v_t_split := app.table_create(a.branch_id, v_area, 'S1', 6, v_qr_split, true);
    v_t_plain := app.table_create(a.branch_id, v_area, 'P1', 4, v_qr_plain);
    IF NOT (SELECT (t->>'splitBillAllowed')::boolean FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'S1')
       OR (SELECT (t->>'splitBillAllowed')::boolean FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'P1') THEN
        RAISE EXCEPTION 'FAIL 1: split switch not stored per table';
    END IF;

    -- Two phones order at S1; the waiter adds a shared naan.
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr_split, sha256('t009-1'));
    PERFORM sys.guest_join(v_qr_split, sha256('t009-2'));
    SELECT * INTO g1 FROM sys.guest_resolve(sha256('t009-1'));
    SELECT * INTO g2 FROM sys.guest_resolve(sha256('t009-2'));
    v_session := g1.session_id;
    PERFORM set_config('app.session_id', v_session::text, true);
    PERFORM set_config('app.guest_id', g1.guest_id::text, true);
    PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_karahi, 'quantity', 2)), NULL);
    PERFORM set_config('app.guest_id', g2.guest_id::text, true);
    PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_naan, 'quantity', 1)), NULL);
    IF NOT (app.guest_session()->'split'->>'allowed')::boolean OR (app.guest_session()->'split'->>'phones')::int <> 2 THEN
        RAISE EXCEPTION 'FAIL 2: guest should be offered a split %', app.guest_session()->'split';
    END IF;
    BEGIN PERFORM app.guest_bill_request('{"mode":"equal","parts":1}'); RAISE EXCEPTION 'FAIL 3: split in 1';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    PERFORM app.guest_bill_request('{"mode":"equal","parts":3}');
    -- Asking for the bill issues the final bill at once, already split.
    IF app.guest_session()->'bill' IS NULL OR app.guest_session()->'bill'->>'billNumber' IS NULL
       OR jsonb_array_length(app.guest_session()->'bill'->'parts') <> 3 THEN
        RAISE EXCEPTION 'FAIL 3b: the request should issue the final bill %', app.guest_session()->'bill';
    END IF;
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.staff_place_order(v_t_split, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_naan, 'quantity', 2)), NULL);

    -- Bill follows the guests' wish: 3 equal parts adding up exactly.
    FOR o IN SELECT (x->>'id')::uuid AS id FROM jsonb_array_elements(app.orders_list(a.branch_id, 'active', 50)) x LOOP
        FOR v_item IN SELECT (i->>'id')::uuid FROM jsonb_array_elements(app.order_get(o.id)->'items') i LOOP
            PERFORM app.order_item_set_status(v_item, 'preparing');
            PERFORM app.order_item_set_status(v_item, 'ready');
        END LOOP;
        PERFORM app.order_serve(o.id);
    END LOOP;
    bill := app.bill_generate(v_session);
    v_bill := (bill->>'id')::uuid;
    IF bill->>'splitMode' <> 'equal' OR jsonb_array_length(bill->'parts') <> 3
       OR (SELECT sum((p->>'amount')::numeric) FROM jsonb_array_elements(bill->'parts') p) <> (bill->>'total')::numeric THEN
        RAISE EXCEPTION 'FAIL 4: equal split %', bill;
    END IF;

    -- By phone: phone 1 pays its karahi, phone 2 its naan, the waiter's naan is shared.
    bill := app.bill_split_set(v_bill, 'by_guest', NULL, NULL);
    IF jsonb_array_length(bill->'parts') <> 2
       OR (SELECT sum((p->>'amount')::numeric) FROM jsonb_array_elements(bill->'parts') p) <> (bill->>'total')::numeric
       OR (bill->'parts'->0->>'amount')::numeric <= (bill->'parts'->1->>'amount')::numeric THEN
        RAISE EXCEPTION 'FAIL 5: per-phone split %', bill->'parts';
    END IF;
    -- Custom amounts must add up.
    BEGIN PERFORM app.bill_split_set(v_bill, 'custom', NULL, ARRAY['100', '200']); RAISE EXCEPTION 'FAIL 6: custom not adding up';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    v_part1 := (bill->'parts'->0->>'id')::uuid;
    v_part2 := (bill->'parts'->1->>'id')::uuid;

    -- The guest sees their own share.
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.session_id', v_session::text, true);
    PERFORM set_config('app.guest_id', g2.guest_id::text, true);
    d := app.guest_session()->'bill';
    IF (SELECT count(*) FROM jsonb_array_elements(d->'parts') p WHERE (p->>'mine')::boolean) <> 1
       OR (SELECT p->>'label' FROM jsonb_array_elements(d->'parts') p WHERE (p->>'mine')::boolean) <> 'Phone 2' THEN
        RAISE EXCEPTION 'FAIL 7: guest share %', d->'parts';
    END IF;
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    -- Pay part 1; the split is now locked; part 1 cannot be paid twice; bill still open.
    r := app.payment_record_part(v_part1, NULL, '5000', gen_random_uuid());
    IF (r->'bill'->>'status') <> 'open' OR (SELECT p->>'status' FROM jsonb_array_elements(r->'bill'->'parts') p WHERE (p->>'no')::int = 1) <> 'paid' THEN
        RAISE EXCEPTION 'FAIL 8: part payment %', r->'bill'->'parts';
    END IF;
    BEGIN PERFORM app.bill_split_set(v_bill, 'equal', 2, NULL); RAISE EXCEPTION 'FAIL 9: split changed after payment';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    BEGIN PERFORM app.payment_record_part(v_part1, NULL, '5000', gen_random_uuid()); RAISE EXCEPTION 'FAIL 10: paid twice';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    BEGIN PERFORM app.session_close(v_session); RAISE EXCEPTION 'FAIL 11: closed with a part unpaid';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    r := app.payment_record_part(v_part2, NULL, '5000', gen_random_uuid());
    IF r->'bill'->>'status' <> 'paid' THEN RAISE EXCEPTION 'FAIL 12: all parts paid => bill paid'; END IF;
    PERFORM app.session_close(v_session);

    -- A table without the switch never splits.
    PERFORM app.staff_place_order(v_t_plain, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_naan, 'quantity', 1)), NULL);
    v_session := (SELECT (t->'session'->>'id')::uuid FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'P1');
    FOR o IN SELECT (x->>'id')::uuid AS id FROM jsonb_array_elements(app.orders_list(a.branch_id, 'active', 50)) x LOOP
        FOR v_item IN SELECT (i->>'id')::uuid FROM jsonb_array_elements(app.order_get(o.id)->'items') i LOOP
            PERFORM app.order_item_set_status(v_item, 'preparing');
            PERFORM app.order_item_set_status(v_item, 'ready');
        END LOOP;
        PERFORM app.order_serve(o.id);
    END LOOP;
    bill := app.bill_generate(v_session);
    BEGIN PERFORM app.bill_split_set((bill->>'id')::uuid, 'equal', 2, NULL); RAISE EXCEPTION 'FAIL 13: split on a plain table';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr_plain, sha256('t009-3'));
    SELECT * INTO g1 FROM sys.guest_resolve(sha256('t009-3'));
    PERFORM set_config('app.guest_id', g1.guest_id::text, true);
    PERFORM set_config('app.session_id', g1.session_id::text, true);
    BEGIN PERFORM app.guest_bill_request('{"mode":"equal","parts":2}'); RAISE EXCEPTION 'FAIL 14: guest split on a plain table';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);

    -- Another restaurant can do none of it.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.bill_split_set((bill->>'id')::uuid, 'none', NULL, NULL); RAISE EXCEPTION 'FAIL 15: cross-tenant split';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.payment_record_part(v_part2, NULL, '1', gen_random_uuid()); RAISE EXCEPTION 'FAIL 16: cross-tenant part payment';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
