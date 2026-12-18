-- =============================================================================
-- Paying online from the table (V037, R__66). Run AS THE API ROLE. Leaves no data.
--   * options go into a bank or wallet account; the QR must be this restaurant's upload
--   * a table without online payment refuses; before the bill, nothing to pay
--   * the guest claims what is due (not a number they type); one claim at a time;
--     they can withdraw it
--   * staff with payment.record confirm (an ordinary wallet payment, bill paid) or
--     reject with a reason; a waiter cannot; a decided claim stays decided
--   * another restaurant sees none of it and cannot touch it
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; bill jsonb; op jsonb;
    v_today date := (now() AT TIME ZONE 'UTC')::date;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_qr text := 'qr31_' || v_rand; v_cat uuid; v_dish uuid; v_area uuid; v_t uuid; v_session uuid;
    v_cash uuid; v_wallet uuid; v_opt uuid; v_claim uuid; v_ali uuid; v_kim uuid; v_ver int;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Scan Cafe', 'scan-cafe-t31', 'PKR', 'Sa', 'sa@t031.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T31', 'other-t31', 'USD', 'Ob', 'ob@t031.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_t    := app.table_create(a.branch_id, v_area, 'P1', 4, v_qr);
    r := app.staff_invite('ali@t031.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t31-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t31-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('kim@t031.test', 'Kim Lee', 'cashier', ARRAY[a.branch_id], sha256('t31-kim'), now() + interval '1 day');
    v_kim := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t31-kim'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    v_cash   := (app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Cash drawer', 'kind', 'cash', 'openingDate', v_today))->>'id')::uuid;
    v_wallet := (app.money_account_save(NULL, NULL, jsonb_build_object('name', 'JazzCash 0300', 'kind', 'wallet', 'openingDate', v_today))->>'id')::uuid;

    -- 1. Options: into a bank or wallet, with something to pay to, and only our own pictures.
    BEGIN PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'Cash', 'accountId', v_cash, 'accountNumber', '1'));
          RAISE EXCEPTION 'FAIL 1: an online option into the cash drawer';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    BEGIN PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'JazzCash', 'accountId', v_wallet));
          RAISE EXCEPTION 'FAIL 2: nothing to pay to';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'JazzCash', 'accountId', v_wallet, 'qrUrl', 'https://evil.example/qr.png'));
          RAISE EXCEPTION 'FAIL 3: a picture from somewhere else';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'JazzCash', 'accountId', v_wallet,
                                       'qrUrl', '/media/' || b.tenant_id || '/' || gen_random_uuid() || '.webp'));
          RAISE EXCEPTION 'FAIL 4: another restaurant''s picture';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    op := app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'JazzCash', 'accountId', v_wallet, 'accountTitle', 'Scan Cafe',
            'accountNumber', '0300-1234567', 'qrUrl', '/media/' || a.tenant_id || '/' || gen_random_uuid() || '.webp',
            'instructions', 'Put your table number in the note'));
    v_opt := (op->>'id')::uuid;
    IF op->>'accountKind' <> 'wallet' OR op->>'accountName' <> 'JazzCash 0300' OR NOT (op->>'isActive')::boolean THEN RAISE EXCEPTION 'FAIL 5: option %', op; END IF;
    PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'Old bank', 'accountId', v_wallet, 'accountNumber', '9', 'isActive', false));
    IF jsonb_array_length(app.pay_option_list()) <> 2 THEN RAISE EXCEPTION 'FAIL 6: list %', app.pay_option_list(); END IF;
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.pay_option_list(); RAISE EXCEPTION 'FAIL 7: a waiter read the options';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', a.user_id::text, true);

    -- 2. A guest at a table without online payment.
    PERFORM sys.guest_join(v_qr, sha256('t31-guest'), NULL, NULL, NULL);
    SELECT * INTO g FROM sys.guest_resolve(sha256('t31-guest'));
    v_session := g.session_id;
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM app.guest_place_order(gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 2)), NULL);
    IF (app.guest_session()->'onlinePay'->>'allowed')::boolean OR jsonb_array_length(app.guest_session()->'onlinePay'->'options') <> 0 THEN
        RAISE EXCEPTION 'FAIL 8: options shown at a table without online payment %', app.guest_session()->'onlinePay';
    END IF;
    BEGIN PERFORM app.guest_pay_claim(v_opt, NULL, NULL); RAISE EXCEPTION 'FAIL 9: claimed at a table without online payment';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 3. Online payment on: the active option shows, but there is no bill yet.
    PERFORM set_config('app.guest_id', '', true); PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF app.tables_set_online_pay(a.branch_id, true) <> 1 THEN RAISE EXCEPTION 'FAIL 10: switch'; END IF;
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true); PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_session()->'onlinePay';
    IF NOT (r->>'allowed')::boolean OR jsonb_array_length(r->'options') <> 1 OR r->'options'->0->>'accountNumber' <> '0300-1234567' THEN
        RAISE EXCEPTION 'FAIL 11: guest options %', r;
    END IF;
    BEGIN PERFORM app.guest_pay_claim(v_opt, NULL, NULL); RAISE EXCEPTION 'FAIL 12: claimed before the bill';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 4. Bill issued (2000): the guest claims what is due, once at a time, and can withdraw.
    PERFORM set_config('app.guest_id', '', true); PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', v_kim::text, true);
    bill := app.bill_generate(v_session);
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true); PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_pay_claim(v_opt, NULL, '  ');
    v_claim := (r->>'id')::uuid;
    IF r->>'status' <> 'pending' OR r->>'amount' <> bill->>'total' OR r->>'reference' IS NOT NULL OR r->>'optionLabel' <> 'JazzCash' THEN
        RAISE EXCEPTION 'FAIL 13: claim % (bill %)', r, bill->>'total';
    END IF;
    BEGIN PERFORM app.guest_pay_claim(v_opt, NULL, 'TX2'); RAISE EXCEPTION 'FAIL 14: a second claim while one is pending';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    PERFORM app.guest_pay_claim_withdraw(v_claim);
    BEGIN PERFORM app.guest_pay_claim_withdraw(v_claim); RAISE EXCEPTION 'FAIL 15: withdrawn twice';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    v_claim := (app.guest_pay_claim(v_opt, NULL, 'TX123')->>'id')::uuid;

    -- 5. Staff: a waiter cannot decide; the cashier sees it, a reason is needed to reject.
    PERFORM set_config('app.guest_id', '', true); PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.payment_claim_confirm(v_claim); RAISE EXCEPTION 'FAIL 16: a waiter confirmed a payment';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', v_kim::text, true);
    r := app.payment_claims_list(a.branch_id);
    IF jsonb_array_length(r) <> 1 OR r->0->>'reference' <> 'TX123' OR r->0->>'tableLabel' <> 'P1' OR r->0->>'accountName' <> 'JazzCash 0300' THEN
        RAISE EXCEPTION 'FAIL 17: cashier list %', r;
    END IF;
    BEGIN PERFORM app.payment_claim_reject(v_claim, 'no'); RAISE EXCEPTION 'FAIL 18: rejected without a reason';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    PERFORM app.payment_claim_reject(v_claim, 'Nothing arrived in JazzCash');
    BEGIN PERFORM app.payment_claim_confirm(v_claim); RAISE EXCEPTION 'FAIL 19: confirmed after rejecting';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true); PERFORM set_config('app.session_id', g.session_id::text, true);
    r := app.guest_session()->'onlinePay'->'claims'->0;
    IF r->>'status' <> 'rejected' OR r->>'rejectReason' <> 'Nothing arrived in JazzCash' THEN RAISE EXCEPTION 'FAIL 20: guest sees %', r; END IF;
    v_claim := (app.guest_pay_claim(v_opt, NULL, 'TX124')->>'id')::uuid;

    -- 6. Confirmed: an ordinary wallet payment into JazzCash; the bill is paid; no more claims.
    PERFORM set_config('app.guest_id', '', true); PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.user_id', v_kim::text, true);
    r := app.payment_claim_confirm(v_claim);
    IF r->'bill'->>'status' <> 'paid' OR r->'bill'->'payments'->0->>'method' <> 'wallet' OR r->'bill'->'payments'->0->>'account' <> 'JazzCash 0300'
       OR r->'bill'->'payments'->0->>'amount' <> bill->>'total' THEN
        RAISE EXCEPTION 'FAIL 21: confirmed payment %', r;
    END IF;
    BEGIN PERFORM app.payment_claim_confirm(v_claim); RAISE EXCEPTION 'FAIL 22: confirmed twice';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    IF (SELECT status FROM jsonb_to_recordset(app.payment_claims_list(a.branch_id, NULL)) AS x(id uuid, status text) WHERE x.id = v_claim) <> 'confirmed' THEN
        RAISE EXCEPTION 'FAIL 23: claim not marked confirmed';
    END IF;
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true); PERFORM set_config('app.session_id', g.session_id::text, true);
    BEGIN PERFORM app.guest_pay_claim(v_opt, NULL, 'TX125'); RAISE EXCEPTION 'FAIL 24: claimed on a paid bill';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    PERFORM set_config('app.guest_id', '', true); PERFORM set_config('app.session_id', '', true);

    -- 7. Another restaurant: sees no options, cannot use our account, list our branch, or decide our claims.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    IF jsonb_array_length(app.pay_option_list(true)) <> 0 THEN RAISE EXCEPTION 'FAIL 25: other restaurant sees our options'; END IF;
    BEGIN PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'Mine', 'accountId', v_wallet, 'accountNumber', '1'));
          RAISE EXCEPTION 'FAIL 26: used our account';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.pay_option_save(v_opt, 1, jsonb_build_object('label', 'Hijack', 'accountId', v_wallet, 'accountNumber', '1'));
          RAISE EXCEPTION 'FAIL 27: changed our option';
    EXCEPTION WHEN SQLSTATE 'DC400' OR SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.payment_claims_list(a.branch_id); RAISE EXCEPTION 'FAIL 28: listed our claims';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.payment_claim_reject(v_claim, 'Not mine at all'); RAISE EXCEPTION 'FAIL 29: decided our claim';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
