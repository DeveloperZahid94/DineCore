-- =============================================================================
-- Guest ratings & reviews. Run AS THE API ROLE. Leaves no data.
--   * only after ordering; one per guest per visit (editable); known tags only
--   * still possible right after the table closes
--   * report numbers; another restaurant sees none of it
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; g2 record; r jsonb; bill jsonb; v_item uuid; v_order uuid;
    v_qr text := 'qr8_' || replace(gen_random_uuid()::text, '-', '') || 'abcdEFGH';
    v_cat uuid; v_dish uuid; v_area uuid; v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Review Cafe', 'review-cafe-t8', 'PKR', 'Ri', 'ri@t008.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T8', 'other-t8', 'USD', 'Bo', 'bo@t008.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Pulao', 'basePrice', '700'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    PERFORM app.table_create(a.branch_id, v_area, 'R1', 4, v_qr);

    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr, sha256('t008-a'));
    PERFORM sys.guest_join(v_qr, sha256('t008-b'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t008-a'));
    SELECT * INTO g2 FROM sys.guest_resolve(sha256('t008-b'));
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);

    -- 1. Nothing ordered yet: no review.
    BEGIN PERFORM app.guest_review_submit(5, NULL, NULL, '{}', NULL); RAISE EXCEPTION 'FAIL 1: review before ordering';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    r := app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    v_order := (r->>'orderId')::uuid;

    -- 2. Bad values refused; good review saved, then changed (still one row).
    BEGIN PERFORM app.guest_review_submit(6, NULL, NULL, '{}', NULL); RAISE EXCEPTION 'FAIL 2: 6 stars';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.guest_review_submit(5, NULL, NULL, ARRAY['hacked'], NULL); RAISE EXCEPTION 'FAIL 3: unknown tag';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    r := app.guest_review_submit(4, 5, 3, ARRAY['tasty_food', 'slow_service'], 'Great pulao, a bit slow');
    IF (r->>'rating')::int <> 4 OR (app.guest_session()->'review'->>'food')::int <> 5 THEN RAISE EXCEPTION 'FAIL 4: saved %', r; END IF;
    r := app.guest_review_submit(5, 5, 4, ARRAY['tasty_food'], 'Great pulao');
    IF (r->>'rating')::int <> 5 THEN RAISE EXCEPTION 'FAIL 5: edit'; END IF;

    -- 3. The other phone at the table rates separately.
    PERFORM set_config('app.guest_id', g2.guest_id::text, true);
    IF app.guest_session()->'review' <> 'null'::jsonb THEN RAISE EXCEPTION 'FAIL 6: sees someone else''s review'; END IF;
    PERFORM app.guest_review_submit(2, 2, 1, ARRAY['cold_food', 'slow_service'], NULL);

    -- 4. Pay and close; a guest can still rate right after.
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    FOR v_item IN SELECT (x->>'id')::uuid FROM jsonb_array_elements(app.order_get(v_order)->'items') x LOOP
        PERFORM app.order_item_set_status(v_item, 'preparing');
        PERFORM app.order_item_set_status(v_item, 'ready');
    END LOOP;
    PERFORM app.order_serve(v_order);
    bill := app.bill_generate(g.session_id);
    PERFORM app.payment_record((bill->>'id')::uuid, bill->>'total', bill->>'total', gen_random_uuid());
    PERFORM app.session_close(g.session_id);
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g2.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    IF (app.guest_review_submit(3, 3, 2, ARRAY['cold_food'], 'Food was cold')->>'rating')::int <> 3 THEN RAISE EXCEPTION 'FAIL 7: after close'; END IF;

    -- 5. Report.
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.report_reviews(a.branch_id, v_today, v_today);
    IF (r->>'count')::int <> 2 OR (r->>'average')::numeric <> 4.00 OR (r->'stars'->>'5')::int <> 1 OR (r->'stars'->>'3')::int <> 1
       OR (SELECT (x->>'count')::int FROM jsonb_array_elements(r->'tags') x WHERE x->>'tag' = 'cold_food') <> 1 THEN
        RAISE EXCEPTION 'FAIL 8: report %', r;
    END IF;

    -- 6. Another restaurant sees none of it.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.report_reviews(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 9: cross-tenant report';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF (app.report_reviews(NULL, v_today, v_today)->>'count')::int <> 0 THEN RAISE EXCEPTION 'FAIL 10: leaks into other report'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
