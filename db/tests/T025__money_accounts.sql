-- =============================================================================
-- Money accounts (V032, R__65). Run AS THE API ROLE. Leaves no data.
--   * set up a cash drawer and a shared bank account with an opening balance
--   * a guest pays into the bank (no change given), another in cash; an expense is paid from
--     the bank, a supplier advance and a staff advance from the drawer; cash is banked
--   * balances, the accounts report (opening, in, out, closing, running balance) agree
--   * older apps that send only a method still work (the branch's account of that kind)
--   * closed accounts take nothing; an account with money cannot be closed; kind is fixed once used
--   * cashiers pick accounts but see no balances; waiters see nothing; another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; bill jsonb;
    v_today date := (now() AT TIME ZONE 'UTC')::date;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_cat uuid; v_dish uuid; v_area uuid; v_t uuid; v_session uuid; v_ali uuid; v_kim uuid; v_sup uuid;
    v_cash uuid; v_bank uuid; v_old uuid; v_move uuid; v_exp uuid; v_key uuid := gen_random_uuid();
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Till Cafe', 'till-cafe-t25', 'PKR', 'Ta', 'ta@t025.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T25', 'other-t25', 'USD', 'Ob', 'ob@t025.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.tax_settings_save((app.tax_settings_get()->>'version')::int, false, NULL, NULL, '[{"name":"GST","kind":"tax","rate":"16"}]'::jsonb);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    r := app.staff_invite('ali@t025.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t25-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t25-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('kim@t025.test', 'Kim Lee', 'cashier', ARRAY[a.branch_id], sha256('t25-kim'), now() + interval '1 day');
    v_kim := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t25-kim'), '$argon2id$v=19$m=65536,t=3,p=4$y');

    -- 1. Accounts.
    v_cash := (app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Cash drawer', 'kind', 'cash', 'branchId', a.branch_id,
                                                                     'openingDate', v_today))->>'id')::uuid;
    r := app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Meezan Bank', 'kind', 'bank', 'number', 'PK00 MEZN 1234',
                                                               'openingBalance', '10000', 'openingDate', v_today - 1));
    v_bank := (r->>'id')::uuid;
    IF r->>'balance' <> '10000.00' OR r->>'branchId' IS NOT NULL THEN RAISE EXCEPTION 'FAIL 1: bank account %', r; END IF;
    BEGIN PERFORM app.money_account_save(NULL, NULL, jsonb_build_object('name', ' meezan bank ', 'kind', 'bank')); RAISE EXCEPTION 'FAIL 2: duplicate name';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    BEGIN PERFORM app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Safe', 'kind', 'vault')); RAISE EXCEPTION 'FAIL 3: unknown kind';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    IF jsonb_array_length(app.money_accounts(a.branch_id)) <> 2 THEN RAISE EXCEPTION 'FAIL 4: list %', app.money_accounts(a.branch_id); END IF;

    -- 2. A guest pays 1160 into the bank: no change, whatever "received" says. Another pays 1160 cash.
    v_t := app.table_create(a.branch_id, v_area, 'B1', 4, 'qr25a_' || v_rand || 'b1');
    PERFORM app.staff_place_order(v_t, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'B1';
    bill := app.bill_generate(v_session);
    r := app.payment_record((bill->>'id')::uuid, bill->>'total', '5000', gen_random_uuid(), v_bank);
    IF r->>'changeDue' <> '0.00' OR r->>'account' <> 'Meezan Bank' OR r->'bill'->'payments'->0->>'method' <> 'bank'
       OR r->'bill'->'payments'->0->>'account' <> 'Meezan Bank' THEN
        RAISE EXCEPTION 'FAIL 5: bank payment %', r;
    END IF;
    v_t := app.table_create(a.branch_id, v_area, 'B2', 4, 'qr25a_' || v_rand || 'b2');
    PERFORM app.staff_place_order(v_t, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 1)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'B2';
    bill := app.bill_generate(v_session);
    r := app.payment_record((bill->>'id')::uuid, bill->>'total', '1200', gen_random_uuid(), v_cash);
    IF r->>'changeDue' <> '40.00' OR r->>'account' <> 'Cash drawer' THEN RAISE EXCEPTION 'FAIL 6: cash payment %', r; END IF;

    -- 3. Money out: rent 3000 from the bank; a supplier advance 500 and a staff advance 200 from the drawer.
    r := app.expense_create(a.branch_id, jsonb_build_object('category', 'Rent', 'amount', '3000', 'paidNow', '3000', 'accountId', v_bank), gen_random_uuid());
    v_exp := (r->>'id')::uuid;
    IF app.expense_get(v_exp)->'payments'->0->>'account' <> 'Meezan Bank' OR app.expense_get(v_exp)->'payments'->0->>'method' <> 'bank' THEN
        RAISE EXCEPTION 'FAIL 7: expense paid from the bank %', app.expense_get(v_exp);
    END IF;
    v_sup := (app.supplier_save(NULL, NULL, 'Veg Co', NULL, NULL)->>'id')::uuid;
    PERFORM app.supplier_advance(a.branch_id, v_sup, '500', NULL, v_today, 'Weekly veg', gen_random_uuid(), v_cash);
    PERFORM app.pay_settings_save(v_kim, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '30000'));
    PERFORM app.pay_adjustment_add(v_kim, date_trunc('month', v_today)::date, 'advance', '200', 'Needed early', NULL, gen_random_uuid(), v_cash);

    -- 4. Bank 300 of the day's cash; a transfer recorded twice is one transfer.
    PERFORM app.account_transfer(v_cash, v_bank, '300', v_today, 'Evening deposit', v_key);
    r := app.account_transfer(v_cash, v_bank, '300', v_today, 'Evening deposit', v_key);
    v_move := (r->>'id')::uuid;
    IF NOT (r->>'duplicate')::boolean OR (app.account_transfers(15, 0)->>'total')::int <> 1 THEN RAISE EXCEPTION 'FAIL 8: transfer twice %', r; END IF;
    BEGIN PERFORM app.account_transfer(v_cash, v_cash, '1', v_today, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 9: same account';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- 5. Balances: drawer 1160 - 500 - 200 - 300 = 160; bank 10000 + 1160 - 3000 + 300 = 8460.
    SELECT jsonb_object_agg(x->>'name', x->>'balance') INTO r FROM jsonb_array_elements(app.money_accounts(a.branch_id)) x;
    IF r->>'Cash drawer' <> '160.00' OR r->>'Meezan Bank' <> '8460.00' THEN RAISE EXCEPTION 'FAIL 10: balances %', r; END IF;
    r := app.report_accounts(NULL, v_today, v_today, NULL, 50, 0);
    IF r->'totals'->>'opening' <> '10000.00' OR r->'totals'->>'in' <> '2620.00' OR r->'totals'->>'out' <> '4000.00'
       OR r->'totals'->>'closing' <> '8620.00' OR (r->>'total')::int <> 7 THEN
        RAISE EXCEPTION 'FAIL 11: accounts report %', r;
    END IF;
    r := app.report_accounts(NULL, v_today, v_today, v_bank, 50, 0);
    IF jsonb_array_length(r->'accounts') <> 1 OR r->'accounts'->0->>'closing' <> '8460.00'
       OR r->'entries'->(jsonb_array_length(r->'entries') - 1)->>'balance' <> '8460.00'
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r->'entries') e WHERE e->>'kind' = 'transfer_in' AND e->>'in' = '300.00') THEN
        RAISE EXCEPTION 'FAIL 12: bank statement %', r;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.report_accounts(NULL, v_today, v_today, v_cash, 50, 0)->'entries') e
                    WHERE e->>'kind' = 'salary' AND e->>'out' = '200.00') THEN
        RAISE EXCEPTION 'FAIL 13: the staff advance left the drawer';
    END IF;

    -- 6. Voiding the transfer puts the money back.
    PERFORM app.account_transfer_void(v_move, 'Deposit bounced');
    SELECT jsonb_object_agg(x->>'name', x->>'balance') INTO r FROM jsonb_array_elements(app.money_accounts(a.branch_id)) x;
    IF r->>'Cash drawer' <> '460.00' OR r->>'Meezan Bank' <> '8160.00' THEN RAISE EXCEPTION 'FAIL 14: after void %', r; END IF;

    -- 7. An older app sends only "bank": the branch's bank account is used.
    PERFORM app.expense_create(a.branch_id, jsonb_build_object('category', 'Gas', 'amount', '60', 'paidNow', '60', 'method', 'bank'), gen_random_uuid());
    IF (SELECT x->>'balance' FROM jsonb_array_elements(app.money_accounts(a.branch_id)) x WHERE x->>'name' = 'Meezan Bank') <> '8100.00'
       OR jsonb_array_length(app.money_accounts(a.branch_id)) <> 2 THEN
        RAISE EXCEPTION 'FAIL 15: method-only payment %', app.money_accounts(a.branch_id);
    END IF;

    -- 8. Rules: the kind is fixed once money moved; money must be moved out before closing; closed takes nothing.
    BEGIN PERFORM app.money_account_save(v_cash, 1, jsonb_build_object('name', 'Cash drawer', 'kind', 'bank', 'branchId', a.branch_id));
        RAISE EXCEPTION 'FAIL 16: kind changed after use';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    r := app.money_account_save(v_cash, 1, jsonb_build_object('name', 'Front till', 'kind', 'cash', 'branchId', a.branch_id, 'openingDate', v_today));
    IF r->>'name' <> 'Front till' THEN RAISE EXCEPTION 'FAIL 17: rename %', r; END IF;
    BEGIN PERFORM app.money_account_archive(v_cash); RAISE EXCEPTION 'FAIL 18: closed with money in it';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    v_old := (app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Old wallet', 'kind', 'wallet'))->>'id')::uuid;
    PERFORM app.money_account_archive(v_old);
    BEGIN PERFORM app.expense_pay(v_exp, '1', NULL, NULL, NULL, gen_random_uuid(), v_old); RAISE EXCEPTION 'FAIL 19: paid from a closed account';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 9. Cashiers choose accounts but see no balances; waiters see nothing.
    PERFORM set_config('app.user_id', v_kim::text, true);
    IF (app.money_accounts(a.branch_id)->0->>'balance') IS NOT NULL THEN RAISE EXCEPTION 'FAIL 20: cashier sees balances'; END IF;
    BEGIN PERFORM app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Mine', 'kind', 'cash')); RAISE EXCEPTION 'FAIL 21: cashier made an account';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.money_accounts(a.branch_id); RAISE EXCEPTION 'FAIL 22: waiter listed accounts';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.account_transfer(v_bank, v_cash, '1', v_today, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 23: waiter moved money';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 10. Another restaurant sees and touches nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.money_accounts(a.branch_id); RAISE EXCEPTION 'FAIL 24: cross-tenant list';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.money_account_save(v_bank, 1, jsonb_build_object('name', 'Mine now', 'kind', 'bank')); RAISE EXCEPTION 'FAIL 25: cross-tenant edit';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.money_account_archive(v_bank); RAISE EXCEPTION 'FAIL 26: cross-tenant archive';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.account_transfer(v_bank, v_cash, '1', v_today, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 27: cross-tenant transfer';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.account_transfer_void(v_move, 'not mine'); RAISE EXCEPTION 'FAIL 28: cross-tenant void';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_accounts(NULL, v_today, v_today, v_bank, 50, 0); RAISE EXCEPTION 'FAIL 29: cross-tenant statement';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.expense_create(b.branch_id, jsonb_build_object('category', 'Gas', 'amount', '1', 'paidNow', '1', 'accountId', v_bank), gen_random_uuid());
        RAISE EXCEPTION 'FAIL 30: paid from another restaurant''s account';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.money_accounts(b.branch_id, true)) <> 0 OR (app.account_transfers(15, 0)->>'total')::int <> 0
       OR jsonb_array_length(app.report_accounts(NULL, v_today, v_today, NULL, 50, 0)->'accounts') <> 0 THEN
        RAISE EXCEPTION 'FAIL 31: another restaurant sees our accounts';
    END IF;

    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
