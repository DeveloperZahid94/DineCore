-- =============================================================================
-- Bill history. Run AS THE API ROLE. Leaves no data.
--   * summary (billed / collected / outstanding / voided), status filter,
--     search by bill number or table, paging; another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; bill jsonb; v_today date := (now() AT TIME ZONE 'UTC')::date;
    v_cat uuid; v_dish uuid; v_area uuid; v_t1 uuid; v_t2 uuid; v_s1 uuid; v_s2 uuid; v_paid_no text;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('History Cafe', 'history-cafe-t10', 'PKR', 'Hi', 'hi@t010.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T10', 'other-t10', 'USD', 'Bo', 'bo@t010.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Biryani', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_t1 := app.table_create(a.branch_id, v_area, 'A1', 4, 'qr10a_' || replace(gen_random_uuid()::text, '-', '') || 'abcd');
    v_t2 := app.table_create(a.branch_id, v_area, 'B2', 4, 'qr10b_' || replace(gen_random_uuid()::text, '-', '') || 'abcd');

    -- A1: billed and paid. B2: one bill voided, then a new open bill.
    PERFORM app.staff_place_order(v_t1, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 2)), NULL);
    PERFORM app.staff_place_order(v_t2, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_s1 FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'A1';
    SELECT (t->'session'->>'id')::uuid INTO v_s2 FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'B2';
    bill := app.bill_generate(v_s1);
    v_paid_no := bill->>'billNumber';
    PERFORM app.payment_record((bill->>'id')::uuid, bill->>'total', bill->>'total', gen_random_uuid());
    bill := app.bill_generate(v_s2);
    PERFORM app.bill_void((bill->>'id')::uuid, 'Wrong table');
    PERFORM app.staff_place_order(v_t2, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    PERFORM app.bill_generate(v_s2);

    -- 1. Summary and list.
    r := app.bills_list(a.branch_id, v_today, v_today, NULL, NULL, 50, 0);
    IF jsonb_array_length(r->'items') <> 3 OR (r->'summary'->>'bills')::int <> 2 OR (r->'summary'->>'paid')::int <> 1
       OR (r->'summary'->>'open')::int <> 1 OR (r->'summary'->>'void')::int <> 1
       OR (r->'summary'->>'billed')::numeric <> (r->'summary'->>'collected')::numeric + (r->'summary'->>'outstanding')::numeric THEN
        RAISE EXCEPTION 'FAIL 1: summary %', r->'summary';
    END IF;
    -- 2. Status filter, search by bill number and by table.
    IF jsonb_array_length(app.bills_list(a.branch_id, v_today, v_today, 'void', NULL, 50, 0)->'items') <> 1
       OR app.bills_list(a.branch_id, v_today, v_today, 'void', NULL, 50, 0)->'items'->0->>'voidReason' <> 'Wrong table' THEN
        RAISE EXCEPTION 'FAIL 2: void filter';
    END IF;
    r := app.bills_list(a.branch_id, v_today, v_today, NULL, v_paid_no, 50, 0);
    IF jsonb_array_length(r->'items') <> 1 OR r->'items'->0->>'status' <> 'paid' THEN RAISE EXCEPTION 'FAIL 3: search by number %', r; END IF;
    IF jsonb_array_length(app.bills_list(a.branch_id, v_today, v_today, NULL, 'b2', 50, 0)->'items') <> 2 THEN RAISE EXCEPTION 'FAIL 4: search by table'; END IF;
    -- 3. Paging and date range.
    r := app.bills_list(a.branch_id, v_today, v_today, NULL, NULL, 2, 0);
    IF jsonb_array_length(r->'items') <> 2 OR NOT (r->>'hasMore')::boolean THEN RAISE EXCEPTION 'FAIL 5: paging %', r; END IF;
    IF jsonb_array_length(app.bills_list(a.branch_id, v_today - 3, v_today - 1, NULL, NULL, 50, 0)->'items') <> 0 THEN RAISE EXCEPTION 'FAIL 6: dates'; END IF;
    BEGIN PERFORM app.bills_list(a.branch_id, v_today - 400, v_today, NULL, NULL, 50, 0); RAISE EXCEPTION 'FAIL 7: range over a year';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- 4. Another restaurant sees nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.bills_list(a.branch_id, v_today, v_today, NULL, NULL, 50, 0); RAISE EXCEPTION 'FAIL 8: cross-tenant list';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.bills_list(NULL, v_today, v_today, NULL, NULL, 50, 0)->'items') <> 0 THEN RAISE EXCEPTION 'FAIL 9: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
