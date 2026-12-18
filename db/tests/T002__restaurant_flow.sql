-- =============================================================================
-- Full restaurant flow + business rules, run AS THE API ROLE (dinecore_app).
-- Setup -> QR -> guest order -> kitchen -> serve -> bill -> cash -> close,
-- plus the critical test scenarios from the SRS (section 15.1). Rolls back.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; r2 jsonb; bill jsonb;
    v_station uuid; v_cat uuid; v_item uuid; v_area uuid; v_table uuid; v_table2 uuid;
    v_qr text := 'qr_' || replace(gen_random_uuid()::text, '-', '') || 'abcdEFGH';
    v_qr_b text := 'qrB' || replace(gen_random_uuid()::text, '-', '') || 'abcdEFGH';
    v_session uuid; v_order uuid; v_ticket uuid; v_idem uuid := gen_random_uuid();
    v_variant_half uuid; v_variant_full uuid; v_opt_naan uuid; v_opt_done uuid;
    v_chef uuid; v_waiter uuid; v_cashier uuid; v_manager uuid;
    v_pay_idem uuid := gen_random_uuid();
    v_n int;
    v_b2 uuid;
BEGIN
    -- ===================================================================== setup
    SELECT * INTO a FROM sys.auth_register_tenant('Flow Grill', 'flow-grill-t', 'PKR', 'Owner A', 'owner@flow.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'Asia/Karachi');
    SELECT * INTO b FROM sys.auth_register_tenant('Other Cafe', 'other-cafe-t', 'USD', 'Owner B', 'owner@other.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Center', 'UTC');

    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    PERFORM app.branch_settings_update(a.branch_id, 1, NULL, NULL, NULL, false, 'Thank you!');
    -- Restaurant-wide taxes: 5% service charge, 16% GST on food AND on the service charge.
    PERFORM app.tax_settings_save((app.tax_settings_get()->>'version')::int, false, 'GST No.', '1234567-8',
        '[{"name":"Service charge","kind":"charge","rate":"5"},{"name":"GST","kind":"tax","rate":"16","appliesToCharges":true}]');

    v_station := app.station_create('Grill', '#ff5500', 1);
    v_cat := app.category_create('Mains', '🍛', 1);
    r := app.menu_item_save(NULL, NULL, jsonb_build_object(
        'categoryId', v_cat, 'stationId', v_station, 'name', 'Karahi', 'description', 'Classic',
        'basePrice', '1000', 'tags', jsonb_build_array('spicy', 'non_veg'), 'allergens', jsonb_build_array('milk', 'gluten'),
        'variants', jsonb_build_array(jsonb_build_object('name', 'Half', 'price', '1000'),
                                      jsonb_build_object('name', 'Full', 'price', '1800')),
        'addOnGroups', jsonb_build_array(
            jsonb_build_object('name', 'Bread', 'minSelect', 0, 'maxSelect', 2,
                               'options', jsonb_build_array(jsonb_build_object('name', 'Naan', 'price', '100'))),
            jsonb_build_object('name', 'Doneness', 'minSelect', 1, 'maxSelect', 1,
                               'options', jsonb_build_array(jsonb_build_object('name', 'Medium', 'price', '0'))))));
    v_item := (r->>'id')::uuid;
    SELECT (v->>'id')::uuid INTO v_variant_half FROM jsonb_array_elements(app.menu_admin_get()->'items'->0->'variants') v WHERE v->>'name' = 'Half';
    SELECT (v->>'id')::uuid INTO v_variant_full FROM jsonb_array_elements(app.menu_admin_get()->'items'->0->'variants') v WHERE v->>'name' = 'Full';
    SELECT (o->>'id')::uuid INTO v_opt_naan FROM jsonb_array_elements(app.menu_admin_get()->'items'->0->'addOnGroups') grp,
           jsonb_array_elements(grp->'options') o WHERE o->>'name' = 'Naan';
    SELECT (o->>'id')::uuid INTO v_opt_done FROM jsonb_array_elements(app.menu_admin_get()->'items'->0->'addOnGroups') grp,
           jsonb_array_elements(grp->'options') o WHERE o->>'name' = 'Medium';
    IF v_variant_full IS NULL OR v_opt_naan IS NULL OR v_opt_done IS NULL THEN RAISE EXCEPTION 'FAIL setup: menu ids'; END IF;

    -- A dish is either vegetarian or not; allergens must come from the standard list.
    BEGIN
        PERFORM app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'X', 'basePrice', '1',
                                                                  'tags', jsonb_build_array('veg', 'non_veg')));
        RAISE EXCEPTION 'FAIL 1b: veg + non-veg accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN
        PERFORM app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'X', 'basePrice', '1',
                                                                  'allergens', jsonb_build_array('kryptonite')));
        RAISE EXCEPTION 'FAIL 1c: unknown allergen accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;

    -- Unsafe media URL rejected
    BEGIN
        PERFORM app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'X', 'basePrice', '1',
                                                                  'imageUrl', 'javascript:alert(1)'));
        RAISE EXCEPTION 'FAIL 1: javascript: URL accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_table := app.table_create(a.branch_id, v_area, 'T1', 4, v_qr);
    v_table2 := app.table_create(a.branch_id, v_area, 'T2', 2, 'qr2_' || replace(gen_random_uuid()::text, '-', '') || 'XYZ');

    -- Staff with rank rules
    r := app.staff_invite('chef@flow.test', 'Chef C', 'chef', ARRAY[a.branch_id], sha256('inv-chef'), now() + interval '2 days');
    v_chef := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('inv-chef'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('waiter@flow.test', 'Waiter W', 'waiter', ARRAY[a.branch_id], sha256('inv-w'), now() + interval '2 days');
    v_waiter := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('inv-w'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('cash@flow.test', 'Cashier K', 'cashier', ARRAY[a.branch_id], sha256('inv-k'), now() + interval '2 days');
    v_cashier := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('inv-k'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('mgr@flow.test', 'Manager M', 'branch_manager', ARRAY[a.branch_id], sha256('inv-m'), now() + interval '2 days');
    v_manager := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('inv-m'), '$argon2id$v=19$m=65536,t=3,p=4$y');

    -- Removing someone invited who never set a password works (they stay 'invited',
    -- archived, and the invitation can no longer be accepted).
    r := app.staff_invite('gone@flow.test', 'Gone G', 'waiter', ARRAY[a.branch_id], sha256('inv-gone'), now() + interval '2 days');
    PERFORM app.staff_archive((r->>'userId')::uuid, 1);
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(app.staff_list()) s WHERE s->>'email' = 'gone@flow.test') THEN
        RAISE EXCEPTION 'FAIL 2a: a removed invitee is still listed';
    END IF;
    BEGIN
        PERFORM sys.auth_accept_invite(sha256('inv-gone'), '$argon2id$v=19$m=65536,t=3,p=4$y');
        RAISE EXCEPTION 'FAIL 2b: a removed invitee accepted the invitation';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- Invitation cannot be reused
    BEGIN
        PERFORM sys.auth_accept_invite(sha256('inv-chef'), '$argon2id$v=19$m=65536,t=3,p=4$z');
        RAISE EXCEPTION 'FAIL 2: invitation reused';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- Branch manager cannot create an admin (rank) nor manage the owner
    PERFORM set_config('app.user_id', v_manager::text, true);
    BEGIN
        PERFORM app.staff_invite('x@flow.test', 'X', 'admin', ARRAY[a.branch_id], sha256('inv-x'), now() + interval '1 day');
        RAISE EXCEPTION 'FAIL 3: manager created an admin';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN
        PERFORM app.staff_update(a.user_id, 1, 'Hacked', NULL, 'waiter', ARRAY[a.branch_id], 'disabled');
        RAISE EXCEPTION 'FAIL 4: manager edited the owner';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- Chef cannot manage menu (permission)
    PERFORM set_config('app.user_id', v_chef::text, true);
    BEGIN
        PERFORM app.category_create('Hack', NULL, 0);
        RAISE EXCEPTION 'FAIL 5: chef managed the menu';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- ===================================================================== guest
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);

    -- Invalid QR rejected
    IF sys.qr_resolve('not-a-real-token-but-long-enough-xxxxxxxxx') IS NOT NULL THEN RAISE EXCEPTION 'FAIL 6: invalid QR resolved'; END IF;
    IF sys.qr_resolve(v_qr)->>'tableLabel' <> 'T1' THEN RAISE EXCEPTION 'FAIL 7: QR did not resolve'; END IF;

    r := sys.guest_join(v_qr, sha256('guest-1'));
    v_session := (r->>'sessionId')::uuid;
    -- Second guest joins the SAME session (one open session per table)
    r2 := sys.guest_join(v_qr, sha256('guest-2'));
    IF (r2->>'sessionId')::uuid <> v_session THEN RAISE EXCEPTION 'FAIL 8: second session opened for the same table'; END IF;

    SELECT * INTO g FROM sys.guest_resolve(sha256('guest-1'));
    PERFORM set_config('app.tenant_id', g.tenant_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);

    IF jsonb_array_length(app.guest_menu()->'items') <> 1 THEN RAISE EXCEPTION 'FAIL 9: guest menu'; END IF;
    r := app.guest_menu()->'items'->0;
    IF r->'allergens' <> '["gluten","milk"]'::jsonb OR NOT (r->'tags' ? 'non_veg') OR r->'popularAddOnIds' <> '[]'::jsonb THEN
        RAISE EXCEPTION 'FAIL 9b: guest menu diet & allergen info %', r;
    END IF;
    -- "Ordered together" needs real history (>= 2 tables): none yet, and a bounded input.
    IF app.guest_suggestions(ARRAY[v_item]) <> '[]'::jsonb THEN RAISE EXCEPTION 'FAIL 9c: suggestions without history'; END IF;
    BEGIN
        PERFORM app.guest_suggestions(array_fill(v_item, ARRAY[31]));
        RAISE EXCEPTION 'FAIL 9d: unbounded suggestions input';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- Missing required option rejected
    BEGIN
        PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object(
            'menuItemId', v_item, 'variantId', v_variant_full, 'quantity', 1)), NULL);
        RAISE EXCEPTION 'FAIL 10: required option not enforced';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- Client-sent price fields are ignored: server prices from the menu.
    r := app.guest_place_order(v_idem, jsonb_build_array(jsonb_build_object(
        'menuItemId', v_item, 'variantId', v_variant_full, 'optionIds', jsonb_build_array(v_opt_naan, v_opt_done),
        'quantity', 2, 'price', '1', 'unitPrice', '0.01', 'note', 'less oil')), 'Window seat');
    v_order := (r->>'orderId')::uuid;
    IF r->>'subtotal' <> '3800.00' THEN RAISE EXCEPTION 'FAIL 11: price manipulation / wrong total %', r->>'subtotal'; END IF;

    -- Duplicate submission returns the same order
    r2 := app.guest_place_order(v_idem, jsonb_build_array(jsonb_build_object(
        'menuItemId', v_item, 'variantId', v_variant_half, 'optionIds', jsonb_build_array(v_opt_done), 'quantity', 9)), NULL);
    IF (r2->>'orderId')::uuid <> v_order OR NOT (r2->>'duplicate')::boolean THEN RAISE EXCEPTION 'FAIL 12: duplicate order created'; END IF;

    -- Option from ANOTHER item / foreign id is rejected
    BEGIN
        PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object(
            'menuItemId', v_item, 'variantId', v_variant_full, 'optionIds', jsonb_build_array(gen_random_uuid(), v_opt_done),
            'quantity', 1)), NULL);
        RAISE EXCEPTION 'FAIL 13: foreign option accepted';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- ===================================================================== kitchen
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', v_chef::text, true);

    SELECT (t->>'id')::uuid INTO v_ticket FROM jsonb_array_elements(app.kitchen_board(a.branch_id, v_station)) t;
    IF v_ticket IS NULL THEN RAISE EXCEPTION 'FAIL 14: ticket not routed to Grill station'; END IF;

    -- Invalid transition rejected (new -> served by chef)
    BEGIN
        PERFORM app.ticket_set_status(v_ticket, 'served');
        RAISE EXCEPTION 'FAIL 15: chef served';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    PERFORM app.ticket_set_status(v_ticket, 'accepted');
    PERFORM app.ticket_set_status(v_ticket, 'preparing');
    PERFORM app.ticket_set_status(v_ticket, 'ready');

    -- Cashier cannot close while order not served
    PERFORM set_config('app.user_id', v_cashier::text, true);
    BEGIN
        PERFORM app.session_close(v_session);
        RAISE EXCEPTION 'FAIL 16: closed with order in progress';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- Waiter serves
    PERFORM set_config('app.user_id', v_waiter::text, true);
    IF app.order_serve(v_order) <> 'served' THEN RAISE EXCEPTION 'FAIL 17: serve'; END IF;

    -- ===================================================================== billing
    PERFORM set_config('app.user_id', v_cashier::text, true);
    bill := app.bill_generate(v_session);
    -- 3800 + 5% service (190) = 3990; tax 16% exclusive = 638.40; total 4628.40
    IF bill->>'subtotal' <> '3800.00' OR bill->>'serviceCharge' <> '190.00' OR bill->>'tax' <> '638.40'
       OR bill->>'total' <> '4628.40' THEN
        RAISE EXCEPTION 'FAIL 18: bill maths %', bill;
    END IF;
    -- Every tax / charge is itemised on the bill, with the restaurant's tax number.
    IF jsonb_array_length(bill->'charges') <> 2 OR bill->'charges'->0->>'amount' <> '190.00'
       OR bill->'charges'->1->>'name' <> 'GST' OR bill->'charges'->1->>'amount' <> '638.40'
       OR bill->>'taxRegistration' <> 'GST No. 1234567-8' THEN
        RAISE EXCEPTION 'FAIL 18b: itemised taxes %', bill->'charges';
    END IF;

    -- Unpaid session cannot close
    BEGIN
        PERFORM app.session_close(v_session);
        RAISE EXCEPTION 'FAIL 19: closed with outstanding balance';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- Overpayment rejected; tendered < amount rejected
    BEGIN
        PERFORM app.payment_record((bill->>'id')::uuid, '5000.00', '5000.00', gen_random_uuid());
        RAISE EXCEPTION 'FAIL 20: overpayment accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    r := app.payment_record((bill->>'id')::uuid, '4628.40', '5000', v_pay_idem);
    IF r->>'changeDue' <> '371.60' OR r->'bill'->>'status' <> 'paid' THEN RAISE EXCEPTION 'FAIL 21: payment %', r; END IF;
    -- Duplicate payment request => same payment
    r2 := app.payment_record((bill->>'id')::uuid, '4628.40', '5000', v_pay_idem);
    IF r2->>'paymentId' <> r->>'paymentId' OR NOT (r2->>'duplicate')::boolean THEN RAISE EXCEPTION 'FAIL 22: duplicate payment'; END IF;
    SELECT count(*) INTO v_n FROM jsonb_array_elements(app.bill_get((bill->>'id')::uuid)->'payments');
    IF v_n <> 1 THEN RAISE EXCEPTION 'FAIL 23: payment count %', v_n; END IF;

    -- Cashier cannot reverse (permission)
    BEGIN
        PERFORM app.payment_reverse((r->>'paymentId')::uuid, 'oops');
        RAISE EXCEPTION 'FAIL 24: cashier reversed a payment';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    PERFORM app.session_close(v_session);

    -- ===================================================================== reports
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.report_sales(a.branch_id, (now() AT TIME ZONE 'Asia/Karachi')::date, (now() AT TIME ZONE 'Asia/Karachi')::date);
    IF r->'days'->0->>'total' <> '4628.40' THEN RAISE EXCEPTION 'FAIL 25: sales report %', r; END IF;
    IF (app.report_best_sellers(a.branch_id, current_date - 1, current_date + 1)->0->>'quantity')::int <> 2 THEN
        RAISE EXCEPTION 'FAIL 26: best sellers';
    END IF;
    IF (app.dashboard(a.branch_id)->>'ordersToday')::int <> 1 THEN RAISE EXCEPTION 'FAIL 27: dashboard'; END IF;

    -- ===================================================================== confirmation (anti-prank)
    PERFORM app.branch_settings_update(a.branch_id, 2, NULL, NULL, NULL, true, NULL);
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.tenant_id', '', true);
    r := sys.guest_join(v_qr, sha256('guest-3'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('guest-3'));
    PERFORM set_config('app.tenant_id', g.tenant_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object(
        'menuItemId', v_item, 'variantId', v_variant_half, 'optionIds', jsonb_build_array(v_opt_done), 'quantity', 1)), NULL);
    IF r->>'status' <> 'awaiting_confirmation' THEN RAISE EXCEPTION 'FAIL 28: order not held for confirmation'; END IF;
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', v_chef::text, true);
    IF jsonb_array_length(app.kitchen_board(a.branch_id, NULL)) <> 0 THEN RAISE EXCEPTION 'FAIL 29: held order visible in kitchen'; END IF;
    PERFORM set_config('app.user_id', v_waiter::text, true);
    PERFORM app.order_confirm((r->>'orderId')::uuid);
    PERFORM set_config('app.user_id', v_chef::text, true);
    IF jsonb_array_length(app.kitchen_board(a.branch_id, NULL)) <> 1 THEN RAISE EXCEPTION 'FAIL 30: confirmed order not in kitchen'; END IF;

    -- ===================================================================== revoked QR, suspension, isolation
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.table_qr_issue(v_table, v_qr_b);       -- regenerate => old QR revoked
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
    BEGIN
        PERFORM sys.guest_join(v_qr, sha256('guest-4'));
        RAISE EXCEPTION 'FAIL 31: revoked QR started a session';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    -- Tenant B cannot see tenant A's kitchen, orders or bills
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.kitchen_board(a.branch_id, NULL); RAISE EXCEPTION 'FAIL 32: cross-tenant kitchen';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.order_get(v_order); RAISE EXCEPTION 'FAIL 33: cross-tenant order';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.bill_get((bill->>'id')::uuid); RAISE EXCEPTION 'FAIL 34: cross-tenant bill';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.menu_admin_get()->'items') <> 0 THEN RAISE EXCEPTION 'FAIL 35: cross-tenant menu'; END IF;
    BEGIN PERFORM app.payment_record((bill->>'id')::uuid, '1', '1', gen_random_uuid()); RAISE EXCEPTION 'FAIL 36: cross-tenant payment';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    -- Suggestions are guest-only (staff of B, or anyone without a table session, get nothing).
    BEGIN PERFORM app.guest_suggestions(ARRAY[v_item]); RAISE EXCEPTION 'FAIL 36e: suggestions without a guest session';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL; END;
    -- Tax settings are per restaurant: B sees none of A's, and B's changes never reach A.
    r := app.tax_settings_get();
    IF jsonb_array_length(r->'rules') <> 0 THEN RAISE EXCEPTION 'FAIL 36b: cross-tenant tax rules %', r->'rules'; END IF;
    -- Prices that include tax: 16% extracted from 1000 = 137.93, total stays 1000.
    r := app.tax_settings_save((r->>'version')::int, true, NULL, NULL, '[{"name":"VAT","kind":"tax","rate":"16"}]');
    IF r->'example'->>'tax' <> '137.93' OR r->'example'->>'total' <> '1000.00' OR (r->'example'->'charges'->0->>'included')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL 36c: inclusive tax maths %', r->'example';
    END IF;

    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF (SELECT count(*) FROM jsonb_array_elements(app.tax_settings_get()->'rules') x WHERE x->>'name' = 'VAT') <> 0 THEN
        RAISE EXCEPTION 'FAIL 36d: tenant B changed tenant A taxes';
    END IF;


    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
