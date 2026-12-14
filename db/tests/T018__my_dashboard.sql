-- =============================================================================
-- "My dashboard" and staff messages. Run AS THE API ROLE. Leaves no data.
--   * a waiter's own numbers: tables, orders, bonuses, leave earned / taken
--   * messages: to everyone or one person; "Got it" shows to the sender;
--     waiters cannot send; other restaurants see nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; v_ali uuid; v_sara uuid; v_cat uuid; v_dish uuid; v_area uuid; v_all uuid; v_dm uuid;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_today date := (now() AT TIME ZONE 'UTC')::date;
    v_period date := date_trunc('month', (now() AT TIME ZONE 'UTC')::date)::date;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Dash Cafe', 'dash-cafe-t18', 'PKR', 'Da', 'da@t018.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T18', 'other-t18', 'USD', 'Ob', 'ob@t018.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    PERFORM app.table_create(a.branch_id, v_area, 'D1', 4, 'qr18a_' || v_rand || 'ab');
    v_ali := (app.staff_invite('ali@t018.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t18-a'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t18-a'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    v_sara := (app.staff_invite('sara@t018.test', 'Sara Khan', 'waiter', ARRAY[a.branch_id], sha256('t18-s'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t18-s'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM app.pay_settings_save(v_ali, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'daily', 'rate', '1000',
        'commissionPct', '2', 'paidLeavePerYear', '24'));
    PERFORM app.pay_adjustment_add(v_ali, v_period, 'bonus', '500', 'Great weekend', NULL, gen_random_uuid());
    PERFORM app.leave_add_for(v_ali, a.branch_id, 'paid', v_today - 5, v_today - 4, NULL);

    -- Ali works a shift; a guest at his table orders.
    PERFORM set_config('app.user_id', v_ali::text, true);
    PERFORM app.shift_start(a.branch_id);
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join('qr18a_' || v_rand || 'ab', sha256('t18-g'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t18-g'));
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 2)), NULL);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.guest_id', '', true);

    -- 1. His own numbers.
    PERFORM set_config('app.user_id', v_ali::text, true);
    r := app.my_dashboard(a.branch_id);
    IF NOT (r->'today'->>'onShift')::boolean OR (r->'today'->>'tables')::int <> 1 OR (r->'today'->>'orders')::int <> 1
       OR (r->'month'->>'orders')::int <> 1 OR jsonb_array_length(r->'daily') <> v_today - v_period + 1 THEN
        RAISE EXCEPTION 'FAIL 1: today / month %', r->'today';
    END IF;
    IF (r->'rewards'->>'bonusMonth')::numeric <> 500 OR jsonb_array_length(r->'rewards'->'bonuses') <> 1 THEN
        RAISE EXCEPTION 'FAIL 2: rewards %', r->'rewards';
    END IF;
    IF (r->'leave'->>'taken')::numeric <> 2 OR (r->'leave'->>'earned')::numeric <= 0
       OR (r->'leave'->>'remaining')::numeric <> greatest((r->'leave'->>'earned')::numeric - 2, 0) THEN
        RAISE EXCEPTION 'FAIL 3: leave %', r->'leave';
    END IF;
    IF NOT (SELECT (d->>'onLeave')::boolean FROM jsonb_array_elements(r->'daily') d WHERE (d->>'day')::date = v_today - 5)
       AND v_today - 5 >= v_period THEN
        RAISE EXCEPTION 'FAIL 4: leave day not marked';
    END IF;

    -- 2. Messages: to everyone, and to Sara only. Waiters cannot send.
    BEGIN PERFORM app.staff_message_send(a.branch_id, NULL, 'hi'); RAISE EXCEPTION 'FAIL 5: waiter sent a message';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_all := app.staff_message_send(a.branch_id, NULL, 'Staff meeting at 4pm');
    v_dm := app.staff_message_send(a.branch_id, v_sara, 'Please cover table 9 tomorrow');
    PERFORM set_config('app.user_id', v_ali::text, true);
    r := app.my_dashboard(a.branch_id)->'messages';
    IF jsonb_array_length(r) <> 1 OR (r->0->>'read')::boolean OR r->0->>'body' <> 'Staff meeting at 4pm' THEN
        RAISE EXCEPTION 'FAIL 6: Ali''s messages %', r;
    END IF;
    PERFORM app.my_messages_read(ARRAY[v_all, v_dm]);   -- he cannot mark Sara's message
    IF NOT (app.my_dashboard(a.branch_id)->'messages'->0->>'read')::boolean THEN RAISE EXCEPTION 'FAIL 7: read'; END IF;
    BEGIN PERFORM app.staff_message_delete(v_all); RAISE EXCEPTION 'FAIL 8: waiter deleted a message';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', v_sara::text, true);
    IF jsonb_array_length(app.my_dashboard(a.branch_id)->'messages') <> 2 THEN RAISE EXCEPTION 'FAIL 9: Sara should get both'; END IF;
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.staff_messages_sent(a.branch_id);
    IF (SELECT jsonb_array_length(x->'readBy') FROM jsonb_array_elements(r) x WHERE (x->>'id')::uuid = v_all) <> 1
       OR (SELECT jsonb_array_length(x->'readBy') FROM jsonb_array_elements(r) x WHERE (x->>'id')::uuid = v_dm) <> 0 THEN
        RAISE EXCEPTION 'FAIL 10: read receipts %', r;
    END IF;
    PERFORM app.staff_message_delete(v_dm);
    IF jsonb_array_length(app.staff_messages_sent(a.branch_id)) <> 1 THEN RAISE EXCEPTION 'FAIL 11: take back'; END IF;

    -- 3. Another restaurant sees nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.my_dashboard(a.branch_id); RAISE EXCEPTION 'FAIL 12: cross-tenant dashboard';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.staff_messages_sent(a.branch_id); RAISE EXCEPTION 'FAIL 13: cross-tenant messages';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.staff_message_delete(v_all); RAISE EXCEPTION 'FAIL 14: cross-tenant delete';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.my_dashboard(b.branch_id)->'messages') <> 0 THEN RAISE EXCEPTION 'FAIL 15: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
