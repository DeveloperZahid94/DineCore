-- =============================================================================
-- Per-dish tracking & "serve together" timing. Run AS THE API ROLE. Leaves no data.
--   * each dish has its own lifecycle; the station ticket follows its dishes
--   * the waiter can serve what is ready (the default) without waiting for the rest
--   * "together" orders stagger start times so all dishes finish at once
--   * another restaurant can never touch these dishes
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; d jsonb;
    v_qr text := 'qr4_' || replace(gen_random_uuid()::text, '-', '') || 'abcdEFGH';
    v_cat uuid; v_grill uuid; v_cold uuid; v_area uuid; v_table uuid;
    v_fries uuid; v_burger uuid; v_steak uuid;
    v_order uuid; v_order2 uuid;
    i_fries uuid; i_burger uuid; i_steak uuid;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Track Grill', 'track-grill-t4', 'PKR', 'Tia', 'tia@t004.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T4', 'other-t4', 'USD', 'Bo', 'bo@t004.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    v_grill := app.station_create('Grill', '#ff5500', 1);
    v_cold  := app.station_create('Fryer', '#00aaff', 2);
    v_cat   := app.category_create('Mains', NULL, 1);
    v_fries  := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'stationId', v_cold,  'name', 'Fries',  'basePrice', '300',  'prepMinutes', 5))->>'id')::uuid;
    v_burger := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'stationId', v_grill, 'name', 'Burger', 'basePrice', '900',  'prepMinutes', 10))->>'id')::uuid;
    v_steak  := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'stationId', v_grill, 'name', 'Steak',  'basePrice', '2500', 'prepMinutes', 15))->>'id')::uuid;
    v_area  := app.area_create(a.branch_id, 'Hall', 1);
    v_table := app.table_create(a.branch_id, v_area, 'T1', 4, v_qr);

    -- Guest orders three dishes (default: deliver each as soon as it is ready).
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr, sha256('t004-guest'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t004-guest'));
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_place_order(gen_random_uuid(), jsonb_build_array(
        jsonb_build_object('menuItemId', v_fries, 'quantity', 1),
        jsonb_build_object('menuItemId', v_burger, 'quantity', 1),
        jsonb_build_object('menuItemId', v_steak, 'quantity', 1)), NULL);
    v_order := (r->>'orderId')::uuid;
    IF (r->>'serveTogether')::boolean OR (r->>'readyInMinutes')::int <> 15 THEN RAISE EXCEPTION 'FAIL 1: order defaults %', r; END IF;

    -- "Together": the 15-min steak starts now, the burger after 5 min, the fries after 10 min.
    r := app.guest_place_order(gen_random_uuid(), jsonb_build_array(
        jsonb_build_object('menuItemId', v_fries, 'quantity', 1),
        jsonb_build_object('menuItemId', v_burger, 'quantity', 1),
        jsonb_build_object('menuItemId', v_steak, 'quantity', 1)), NULL, true);
    v_order2 := (r->>'orderId')::uuid;
    d := (app.guest_session()->'orders') ;
    SELECT x INTO d FROM jsonb_array_elements(app.guest_session()->'orders') x WHERE (x->>'id')::uuid = v_order2;
    IF NOT (d->>'serveTogether')::boolean THEN RAISE EXCEPTION 'FAIL 2: together flag'; END IF;
    IF (SELECT extract(epoch FROM (x->>'fireAt')::timestamptz - (SELECT (y->>'fireAt')::timestamptz FROM jsonb_array_elements(d->'items') y WHERE y->>'name' = 'Steak'))
          FROM jsonb_array_elements(d->'items') x WHERE x->>'name' = 'Fries') <> 600 THEN
        RAISE EXCEPTION 'FAIL 3: fries should start 10 min after the steak %', d->'items';
    END IF;
    IF (SELECT count(DISTINCT date_trunc('second', (x->>'readyBy')::timestamptz)) FROM jsonb_array_elements(d->'items') x) <> 1 THEN
        RAISE EXCEPTION 'FAIL 4: together dishes should all be ready at the same time %', d->'items';
    END IF;

    -- Another restaurant cannot touch these dishes.
    SELECT (x->>'id')::uuid INTO i_fries FROM jsonb_array_elements(app.guest_session()->'orders') o, jsonb_array_elements(o->'items') x
     WHERE (o->>'id')::uuid = v_order AND x->>'name' = 'Fries';
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.order_item_set_status(i_fries, 'ready'); RAISE EXCEPTION 'FAIL 5: cross-tenant kitchen action';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.order_items_serve(ARRAY[i_fries]); RAISE EXCEPTION 'FAIL 6: cross-tenant serve';
    EXCEPTION WHEN SQLSTATE 'DC404' OR SQLSTATE 'DC422' THEN NULL; END;

    -- Back to the restaurant: the fries finish first and go out on their own.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    SELECT (x->>'id')::uuid INTO i_burger FROM jsonb_array_elements(app.order_get(v_order)->'items') x WHERE x->>'name' = 'Burger';
    SELECT (x->>'id')::uuid INTO i_steak  FROM jsonb_array_elements(app.order_get(v_order)->'items') x WHERE x->>'name' = 'Steak';
    BEGIN PERFORM app.order_items_serve(ARRAY[i_fries]); RAISE EXCEPTION 'FAIL 7: served a dish that is not ready';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    PERFORM app.order_item_set_status(i_steak, 'preparing');
    PERFORM app.order_item_set_status(i_fries, 'ready');
    IF app.order_items_serve(ARRAY[i_fries]) <> 1 THEN RAISE EXCEPTION 'FAIL 8: serve fries'; END IF;
    d := app.order_get(v_order);
    IF (d->>'itemsServed')::int <> 1 OR d->>'status' = 'served' THEN RAISE EXCEPTION 'FAIL 9: partial serve %', d; END IF;
    -- The fryer ticket (fries only) is done; the grill ticket is still cooking.
    IF (SELECT x->>'status' FROM jsonb_array_elements(d->'tickets') x WHERE x->>'stationName' = 'Fryer') <> 'served'
       OR (SELECT x->>'status' FROM jsonb_array_elements(d->'tickets') x WHERE x->>'stationName' = 'Grill') <> 'preparing' THEN
        RAISE EXCEPTION 'FAIL 10: tickets should follow their dishes %', d->'tickets';
    END IF;
    -- Started dishes are estimated from their start time; served ones leave the kitchen board.
    IF (SELECT (x->>'readyBy')::timestamptz FROM jsonb_array_elements(d->'items') x WHERE x->>'name' = 'Steak')
       IS DISTINCT FROM (SELECT (x->>'startedAt')::timestamptz + interval '15 minutes' FROM jsonb_array_elements(d->'items') x WHERE x->>'name' = 'Steak') THEN
        RAISE EXCEPTION 'FAIL 11: steak estimate';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(app.kitchen_board(a.branch_id, NULL)) t, jsonb_array_elements(t->'items') x
                WHERE (x->>'id')::uuid = i_fries) THEN
        RAISE EXCEPTION 'FAIL 12: served dish still on the kitchen board';
    END IF;

    -- Undo works, invalid jumps are refused.
    BEGIN PERFORM app.order_item_set_status(i_burger, 'served'); RAISE EXCEPTION 'FAIL 13: kitchen served a dish';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    PERFORM app.order_item_set_status(i_burger, 'ready');
    PERFORM app.order_item_set_status(i_burger, 'preparing');   -- tapped by mistake
    PERFORM app.order_item_set_status(i_burger, 'ready');
    PERFORM app.order_item_set_status(i_steak, 'ready');
    IF app.order_serve(v_order) <> 'served' THEN RAISE EXCEPTION 'FAIL 14: order should be fully served'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
