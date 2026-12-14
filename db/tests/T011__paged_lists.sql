-- =============================================================================
-- Paged lists (orders, audit log, WhatsApp log). Run AS THE API ROLE. Leaves no data.
--   * a page of rows + the total; search covers every row, not just one page
--   * another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE a record; b record; r jsonb; v_cat uuid; v_dish uuid; v_area uuid; v_t1 uuid; v_t2 uuid; v_no int; i int;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Pages Cafe', 'pages-cafe-t11', 'PKR', 'Pa', 'pa@t011.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T11', 'other-t11', 'USD', 'Bo', 'bo@t011.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Tea', 'basePrice', '100'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_t1 := app.table_create(a.branch_id, v_area, '1', 4, 'qr11a_' || replace(gen_random_uuid()::text, '-', '') || 'abcd');
    v_t2 := app.table_create(a.branch_id, v_area, '22', 4, 'qr11b_' || replace(gen_random_uuid()::text, '-', '') || 'abcd');
    FOR i IN 1..5 LOOP
        PERFORM app.staff_place_order(CASE WHEN i = 5 THEN v_t2 ELSE v_t1 END, gen_random_uuid(),
                                      jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    END LOOP;

    -- 1. Orders: pages + total; search by table and by number across all pages.
    r := app.orders_page(a.branch_id, 'all', NULL, 2, 0);
    IF (r->>'total')::int <> 5 OR jsonb_array_length(r->'items') <> 2 THEN RAISE EXCEPTION 'FAIL 1: page 1 %', r->>'total'; END IF;
    r := app.orders_page(a.branch_id, 'all', NULL, 2, 4);
    IF jsonb_array_length(r->'items') <> 1 THEN RAISE EXCEPTION 'FAIL 2: last page'; END IF;
    v_no := (r->'items'->0->>'orderNumber')::int;                 -- the oldest order, never on page 1
    IF (app.orders_page(a.branch_id, 'all', '#' || v_no, 2, 0)->>'total')::int <> 1 THEN RAISE EXCEPTION 'FAIL 3: search by number'; END IF;
    IF (app.orders_page(a.branch_id, 'all', '22', 2, 0)->>'total')::int <> 1 THEN RAISE EXCEPTION 'FAIL 4: search by table'; END IF;
    IF (app.orders_page(a.branch_id, 'all', 'Table 1', 50, 0)->>'total')::int <> 4 THEN RAISE EXCEPTION 'FAIL 5: "Table 1"'; END IF;

    -- 2. Audit log: pages + search by action.
    r := app.audit_page(NULL, NULL, NULL, NULL, 3, 0);
    IF (r->>'total')::int < 5 OR jsonb_array_length(r->'items') <> 3 THEN RAISE EXCEPTION 'FAIL 6: audit page %', r->>'total'; END IF;
    r := app.audit_page('table created', NULL, NULL, NULL, 50, 0);
    IF (r->>'total')::int <> 2 OR r->'items'->0->>'action' <> 'table.created' THEN RAISE EXCEPTION 'FAIL 7: audit search %', r; END IF;
    IF (app.audit_page(NULL, NULL, now() + interval '1 day', NULL, 50, 0)->>'total')::int <> 0 THEN RAISE EXCEPTION 'FAIL 8: audit window'; END IF;
    -- On-screen names ("Table opened") arrive as action codes.
    IF (app.audit_page('opened', ARRAY['session.opened'], NULL, NULL, 50, 0)->>'total')::int <> 2 THEN RAISE EXCEPTION 'FAIL 8b: by friendly name'; END IF;

    -- 3. WhatsApp log: empty but well-formed.
    IF (app.whatsapp_log_page(NULL, 25, 0)->>'total')::int <> 0 THEN RAISE EXCEPTION 'FAIL 9: whatsapp page'; END IF;

    -- 4. Another restaurant sees nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.orders_page(a.branch_id, 'all', NULL, 25, 0); RAISE EXCEPTION 'FAIL 10: cross-tenant orders';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF app.audit_page('table created', NULL, NULL, NULL, 50, 0)::text LIKE '%' || a.tenant_id::text || '%'
       OR (app.audit_page('table created', NULL, NULL, NULL, 50, 0)->>'total')::int <> 0 THEN
        RAISE EXCEPTION 'FAIL 11: cross-tenant audit';
    END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
