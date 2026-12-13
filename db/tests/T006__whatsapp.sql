-- =============================================================================
-- WhatsApp notifications. Run AS THE API ROLE. Leaves no data.
--   * nothing is queued without an opt-in, or when the restaurant switched it off
--   * order updates, receipts and booking confirmations are queued by the events
--   * the stop link withdraws consent and already-queued messages are skipped
--   * the access token is never returned; another restaurant sees none of it
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; d jsonb; bill jsonb; c record;
    v_qr text := 'qr6_' || replace(gen_random_uuid()::text, '-', '') || 'abcdEFGH';
    v_cat uuid; v_dish uuid; v_area uuid; v_table uuid; v_order uuid; v_item uuid; v_token text; v_res jsonb;
    v_phone text := '+923001234567';
    v_wording text := 'I agree to receive order updates and my receipt from WA Cafe on WhatsApp.';
    n int;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('WA Cafe', 'wa-cafe-t6', 'PKR', 'Wes', 'wes@t006.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T6', 'other-t6', 'USD', 'Bo', 'bo@t006.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Biryani', 'basePrice', '800', 'prepMinutes', 12))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_table := app.table_create(a.branch_id, v_area, 'W1', 4, v_qr);

    -- 1. Settings: a stored token is never returned; real providers need one.
    BEGIN
        PERFORM app.whatsapp_settings_save(0, jsonb_build_object('provider', 'meta', 'enabled', true, 'senderId', '1234567890'), NULL, NULL);
        RAISE EXCEPTION 'FAIL 1: Meta without a token accepted';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    d := app.whatsapp_settings_save(0, jsonb_build_object('provider', 'meta', 'enabled', false, 'senderId', '1234567890'), 'ENCRYPTED-BLOB', 'ab12');
    IF d ? 'secretEnc' OR d::text LIKE '%ENCRYPTED-BLOB%' OR d->>'secretHint' <> 'ab12' THEN RAISE EXCEPTION 'FAIL 2: token leaked %', d; END IF;
    BEGIN
        PERFORM app.whatsapp_settings_save(0, jsonb_build_object('provider', 'dev', 'enabled', true), NULL, NULL);
        RAISE EXCEPTION 'FAIL 3: stale settings accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    d := app.whatsapp_settings_save((d->>'version')::int, jsonb_build_object('provider', 'dev', 'enabled', true), NULL, NULL);
    IF d->>'provider' <> 'dev' OR (d->>'hasSecret')::boolean THEN RAISE EXCEPTION 'FAIL 4: switching provider must drop the old token %', d; END IF;

    -- 2. A guest without opt-in gets nothing.
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr, sha256('t006-guest'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t006-guest'));
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    IF NOT (app.guest_session()->'whatsapp'->>'enabled')::boolean THEN RAISE EXCEPTION 'FAIL 5: guest should be offered updates'; END IF;
    PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);

    -- 3. Opt in (bad numbers refused), then order: confirmation queued with the estimate.
    BEGIN PERFORM app.guest_whatsapp_optin('0300123', v_wording); RAISE EXCEPTION 'FAIL 6: bad phone accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    IF app.guest_whatsapp_optin(v_phone, v_wording)->>'phoneHint' <> '…4567' THEN RAISE EXCEPTION 'FAIL 7: opt-in'; END IF;
    r := app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 2)), NULL);
    v_order := (r->>'orderId')::uuid;

    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    d := app.whatsapp_log(50);
    IF jsonb_array_length(d) <> 1 OR d->0->>'kind' <> 'order_confirmed' OR d->0->>'to' <> '…4567' THEN
        RAISE EXCEPTION 'FAIL 8: exactly one confirmation for the opted-in order %', d;
    END IF;
    IF d::text LIKE '%' || v_phone || '%' THEN RAISE EXCEPTION 'FAIL 9: log must mask the phone'; END IF;

    -- 4. The sender claims it (full number, stop link token) and marks it sent.
    SELECT * INTO c FROM sys.whatsapp_claim(10);
    IF c.phone <> v_phone OR c.kind <> 'order_confirmed' OR (c.params->>'minutes')::int <> 12 OR c.stop_token IS NULL THEN
        RAISE EXCEPTION 'FAIL 10: claim %', row_to_json(c);
    END IF;
    v_token := c.stop_token;
    PERFORM sys.whatsapp_mark(c.id, true, 'dev', 'dev-1', NULL, false);
    IF app.whatsapp_log(50)->0->>'status' <> 'sent' THEN RAISE EXCEPTION 'FAIL 11: not marked sent'; END IF;
    IF EXISTS (SELECT 1 FROM sys.whatsapp_claim(10)) THEN RAISE EXCEPTION 'FAIL 12: sent twice'; END IF;

    -- 5. Food ready -> update (also for the order placed just before opting in); paid bill -> receipt.
    FOR v_item IN SELECT (x->>'id')::uuid FROM jsonb_array_elements(app.order_get(v_order)->'items') x LOOP
        PERFORM app.order_item_set_status(v_item, 'preparing');
        PERFORM app.order_item_set_status(v_item, 'ready');
    END LOOP;
    FOR v_item IN SELECT (o->>'id')::uuid FROM jsonb_array_elements(app.orders_list(a.branch_id, 'active', 50)) o LOOP
        FOR c IN SELECT (x->>'id')::uuid AS id FROM jsonb_array_elements(app.order_get(v_item)->'items') x LOOP
            BEGIN PERFORM app.order_item_set_status(c.id, 'preparing'); EXCEPTION WHEN OTHERS THEN NULL; END;
            BEGIN PERFORM app.order_item_set_status(c.id, 'ready'); EXCEPTION WHEN OTHERS THEN NULL; END;
        END LOOP;
        PERFORM app.order_serve(v_item);
    END LOOP;
    bill := app.bill_generate(g.session_id);
    PERFORM app.payment_record((bill->>'id')::uuid, bill->>'total', bill->>'total', gen_random_uuid());
    d := app.whatsapp_log(50);
    IF (SELECT count(*) FROM jsonb_array_elements(d) x WHERE x->>'kind' = 'order_ready') <> 2
       OR (SELECT count(*) FROM jsonb_array_elements(d) x WHERE x->>'kind' = 'receipt' AND x->>'summary' LIKE 'Receipt %') <> 1 THEN
        RAISE EXCEPTION 'FAIL 13: ready update and receipt expected %', d;
    END IF;

    -- 6. The stop link withdraws consent; queued messages are skipped, not sent.
    IF (SELECT opted_in FROM sys.whatsapp_stop_info(v_token)) IS NOT TRUE THEN RAISE EXCEPTION 'FAIL 14: stop info'; END IF;
    IF sys.whatsapp_stop(v_token) <> 'WA Cafe' THEN RAISE EXCEPTION 'FAIL 15: stop'; END IF;
    IF EXISTS (SELECT 1 FROM sys.whatsapp_claim(10)) THEN RAISE EXCEPTION 'FAIL 16: messages after opt-out'; END IF;
    IF (SELECT count(*) FROM jsonb_array_elements(app.whatsapp_log(50)) x WHERE x->>'status' = 'skipped') <> 3 THEN
        RAISE EXCEPTION 'FAIL 17: queued messages should be skipped %', app.whatsapp_log(50);
    END IF;
    BEGIN PERFORM sys.whatsapp_stop(repeat('0', 64)); RAISE EXCEPTION 'FAIL 18: unknown stop token';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    -- 7. Bookings: only with the guest's agreement; cancelling sends a cancellation.
    n := jsonb_array_length(app.whatsapp_log(50));
    PERFORM app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object(
        'guestName', 'No Consent', 'partySize', 2, 'startsAt', now() + interval '3 hours', 'guestPhone', '0300 7654321'));
    IF jsonb_array_length(app.whatsapp_log(50)) <> n THEN RAISE EXCEPTION 'FAIL 19: booking without consent messaged'; END IF;
    v_res := app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object(
        'guestName', 'Sana', 'partySize', 4, 'startsAt', now() + interval '1 day', 'guestPhone', '0300 7654321',
        'whatsappConsent', true, 'whatsappPhone', '+923007654321', 'whatsappWording', 'Guest agreed on the phone'));
    IF NOT (v_res->>'whatsapp')::boolean OR app.whatsapp_log(50)->0->>'kind' <> 'reservation_confirmed' THEN
        RAISE EXCEPTION 'FAIL 20: booking confirmation %', app.whatsapp_log(50)->0;
    END IF;
    PERFORM app.reservation_set_status((v_res->>'id')::uuid, (v_res->>'version')::int, 'cancelled');
    IF app.whatsapp_log(50)->0->>'kind' <> 'reservation_cancelled' THEN RAISE EXCEPTION 'FAIL 21: cancellation'; END IF;

    -- 8. Switched off: nothing is queued.
    d := app.whatsapp_settings_get();
    PERFORM app.whatsapp_settings_save((d->>'version')::int, (d - 'version') || jsonb_build_object('enabled', false), NULL, NULL);
    n := jsonb_array_length(app.whatsapp_log(50));
    PERFORM app.reservation_save(NULL, NULL, a.branch_id, jsonb_build_object(
        'guestName', 'Off', 'partySize', 2, 'startsAt', now() + interval '2 days',
        'whatsappConsent', true, 'whatsappPhone', '+923007654321'));
    IF jsonb_array_length(app.whatsapp_log(50)) <> n THEN RAISE EXCEPTION 'FAIL 22: messaged while switched off'; END IF;

    -- 9. Another restaurant sees none of it.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    IF (app.whatsapp_settings_get()->>'configured')::boolean THEN RAISE EXCEPTION 'FAIL 23: sees other settings'; END IF;
    IF jsonb_array_length(app.whatsapp_log(50)) <> 0 THEN RAISE EXCEPTION 'FAIL 24: sees other messages'; END IF;
    PERFORM app.whatsapp_test_result(true, NULL);   -- touches only its own (absent) row
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF app.whatsapp_settings_get()->>'lastTestOk' IS NOT NULL THEN RAISE EXCEPTION 'FAIL 25: cross-tenant test result'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
