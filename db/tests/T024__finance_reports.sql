-- =============================================================================
-- Finance reports (db/functions/R__61). Run AS THE API ROLE. Leaves no data.
-- Known numbers in, exact numbers out:
--   A1  2 Karahi (1000) + 3 Soda (100) = 2300, service 10% = 230, GST 16% = 368, total 2898, paid
--   A2  1 Karahi, bill voided (1260)
--   A3  1 Soda, paid 126 then the payment reversed: the bill is open again, not a sale
--   expenses: Groceries 1000 paid cash, Rent 5000 on credit, Salaries 700 paid cash
--   then menu prices switch to "include tax": A4 1 Karahi = 1000 incl. GST, service 100,
--   GST 137.93 inside the price, total 1100, net sales 862.07
-- Also: paging, filters, payroll per branch, waiters see nothing, another restaurant sees nothing.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; bill jsonb; pay jsonb;
    v_today date := (now() AT TIME ZONE 'UTC')::date;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_mains uuid; v_drinks uuid; v_karahi uuid; v_soda uuid; v_area uuid; v_ali uuid; v_kim uuid; v_sup uuid; v_groc uuid;
    v_t uuid; v_session uuid;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Books Cafe', 'books-cafe-t24', 'PKR', 'Ba', 'ba@t024.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T24', 'other-t24', 'USD', 'Ob', 'ob@t024.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    PERFORM app.tax_settings_save((app.tax_settings_get()->>'version')::int, false, 'NTN', '1234567-8',
        '[{"name":"Service","kind":"charge","rate":"10"},{"name":"GST","kind":"tax","rate":"16"}]'::jsonb);
    v_mains  := app.category_create('Mains', NULL, 1);
    v_drinks := app.category_create('Drinks', NULL, 2);
    v_karahi := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_mains, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_soda   := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_drinks, 'name', 'Soda', 'basePrice', '100'))->>'id')::uuid;
    v_area   := app.area_create(a.branch_id, 'Hall', 1);
    r := app.staff_invite('ali@t024.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t24-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t24-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('kim@t024.test', 'Kim Lee', 'cashier', ARRAY[a.branch_id], sha256('t24-kim'), now() + interval '1 day');
    v_kim := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t24-kim'), '$argon2id$v=19$m=65536,t=3,p=4$y');

    -- A1: paid.
    v_t := app.table_create(a.branch_id, v_area, 'A1', 4, 'qr24a_' || v_rand || 'a1');
    PERFORM app.staff_place_order(v_t, gen_random_uuid(), jsonb_build_array(
        jsonb_build_object('menuItemId', v_karahi, 'quantity', 2), jsonb_build_object('menuItemId', v_soda, 'quantity', 3)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'A1';
    bill := app.bill_generate(v_session);
    IF bill->>'total' <> '2898.00' THEN RAISE EXCEPTION 'FAIL 1: A1 bill %', bill; END IF;
    PERFORM app.payment_record((bill->>'id')::uuid, '2898', '3000', gen_random_uuid());

    -- A2: voided.
    v_t := app.table_create(a.branch_id, v_area, 'A2', 4, 'qr24a_' || v_rand || 'a2');
    PERFORM app.staff_place_order(v_t, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_karahi, 'quantity', 1)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'A2';
    bill := app.bill_generate(v_session);
    PERFORM app.bill_void((bill->>'id')::uuid, 'Guest left');

    -- A3: paid, then the payment reversed.
    v_t := app.table_create(a.branch_id, v_area, 'A3', 4, 'qr24a_' || v_rand || 'a3');
    PERFORM app.staff_place_order(v_t, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_soda, 'quantity', 1)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'A3';
    bill := app.bill_generate(v_session);
    pay := app.payment_record((bill->>'id')::uuid, '126', '126', gen_random_uuid());
    PERFORM app.payment_reverse((pay->>'paymentId')::uuid, 'Wrong table');

    -- Expenses.
    v_sup := (app.supplier_save(NULL, NULL, 'Landlord', NULL, NULL)->>'id')::uuid;
    PERFORM app.expense_create(a.branch_id, jsonb_build_object('category', 'Groceries', 'amount', '1000', 'paidNow', '1000', 'method', 'cash'), gen_random_uuid());
    PERFORM app.expense_create(a.branch_id, jsonb_build_object('category', 'Rent', 'supplierId', v_sup, 'amount', '5000'), gen_random_uuid());
    PERFORM app.expense_create(a.branch_id, jsonb_build_object('category', 'Salaries', 'amount', '700', 'paidNow', '700', 'method', 'cash'), gen_random_uuid());
    SELECT (c->>'id')::uuid INTO v_groc FROM jsonb_array_elements(app.expense_categories()) c WHERE c->>'name' = 'Groceries';

    -- 1. Profit & loss.
    r := app.report_pnl(NULL, v_today, v_today);
    IF r->'income'->>'netSales' <> '2300.00' OR r->'income'->>'serviceCharges' <> '230.00' OR r->'income'->>'total' <> '2530.00'
       OR r->'income'->>'taxCollected' <> '368.00' OR r->'income'->>'grossReceipts' <> '2898.00' OR (r->'income'->>'bills')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 2: income %', r->'income';
    END IF;
    IF r->'expenses'->>'total' <> '6700.00' OR jsonb_array_length(r->'expenses'->'byCategory') <> 3
       OR r->'expenses'->'byCategory'->0->>'name' <> 'Rent' OR r->>'netProfit' <> '-4170.00' THEN
        RAISE EXCEPTION 'FAIL 3: expenses / profit %', r;
    END IF;
    IF jsonb_array_length(r->'months') <> 1 OR r->'months'->0->>'profit' <> '-4170.00' OR r->'head'->>'taxNumber' <> '1234567-8'
       OR r->'head'->>'restaurant' <> 'Books Cafe' OR NOT (r->'head'->>'allBranches')::boolean THEN
        RAISE EXCEPTION 'FAIL 4: months / head %', r;
    END IF;

    -- 2. Sales book: the reversed payment and the voided bill are not sales.
    r := app.report_sales_book(a.branch_id, v_today, v_today);
    IF r->'totals'->>'total' <> '2898.00' OR (r->'totals'->>'bills')::int <> 1 OR r->'totals'->>'netSales' <> '2300.00'
       OR jsonb_array_length(r->'days') <> 1 OR r->'days'->0->>'tax' <> '368.00' THEN
        RAISE EXCEPTION 'FAIL 5: sales %', r;
    END IF;
    IF r->'payments'->0->>'amount' <> '2898.00' OR (r->'payments'->0->>'count')::int <> 1
       OR r->'payments'->0->>'reversedAmount' <> '126.00' OR (r->'voided'->>'count')::int <> 1 OR r->'voided'->>'amount' <> '1260.00' THEN
        RAISE EXCEPTION 'FAIL 6: payments / voided %', r;
    END IF;

    -- 3. Item sales add up to the paid bills' subtotal.
    r := app.report_item_sales(NULL, v_today, v_today);
    IF r->'totals'->>'amount' <> '2300.00' OR (r->'totals'->>'quantity')::int <> 5 OR jsonb_array_length(r->'items') <> 2
       OR r->'items'->0->>'name' <> 'Karahi' OR r->'items'->0->>'category' <> 'Mains' OR (r->'items'->0->>'quantity')::int <> 2
       OR jsonb_array_length(r->'categories') <> 2 THEN
        RAISE EXCEPTION 'FAIL 7: items %', r;
    END IF;

    -- 4. Tax: each line as printed on the bills.
    r := app.report_tax(NULL, v_today, v_today);
    IF (SELECT l->>'amount' FROM jsonb_array_elements(r->'lines') l WHERE l->>'name' = 'GST') <> '368.00'
       OR (SELECT l->>'amount' FROM jsonb_array_elements(r->'lines') l WHERE l->>'name' = 'Service') <> '230.00'
       OR r->'months'->0->'byTax'->>'GST 16%' <> '368.00' OR r->'totals'->>'tax' <> '368.00' THEN
        RAISE EXCEPTION 'FAIL 8: tax %', r;
    END IF;

    -- 5. Bill register: paid and voided, paged; the re-opened bill is not listed.
    r := app.report_bill_register(NULL, v_today, v_today, 'all', 1, 0);
    IF (r->>'total')::int <> 2 OR jsonb_array_length(r->'items') <> 1 OR (r->'totals'->>'voided')::int <> 1
       OR r->'totals'->>'total' <> '2898.00' OR r->'totals'->>'voidedAmount' <> '1260.00' OR r->'items'->0->>'table' <> 'A1' THEN
        RAISE EXCEPTION 'FAIL 9: register %', r;
    END IF;
    r := app.report_bill_register(NULL, v_today, v_today, 'void', 50, 0);
    IF (r->>'total')::int <> 1 OR r->'items'->0->>'voidReason' <> 'Guest left' THEN RAISE EXCEPTION 'FAIL 10: voided register %', r; END IF;
    BEGIN PERFORM app.report_bill_register(NULL, v_today, v_today, 'open', 50, 0); RAISE EXCEPTION 'FAIL 11: bad status';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- 6. Expense book and its filters.
    r := app.report_expense_book(NULL, v_today, v_today, NULL, NULL, 'all', 2, 0);
    IF (r->>'total')::int <> 3 OR jsonb_array_length(r->'items') <> 2 OR r->'totals'->>'amount' <> '6700.00'
       OR r->'totals'->>'paid' <> '1700.00' OR r->'totals'->>'due' <> '5000.00' THEN
        RAISE EXCEPTION 'FAIL 12: expense book %', r;
    END IF;
    IF app.report_expense_book(NULL, v_today, v_today, NULL, NULL, 'exclude', 50, 0)->'totals'->>'amount' <> '6000.00'
       OR app.report_expense_book(NULL, v_today, v_today, NULL, NULL, 'only', 50, 0)->'totals'->>'amount' <> '700.00'
       OR app.report_expense_book(NULL, v_today, v_today, v_groc, NULL, 'all', 50, 0)->'totals'->>'amount' <> '1000.00'
       OR app.report_expense_book(NULL, v_today, v_today, NULL, v_sup, 'all', 50, 0)->'totals'->>'due' <> '5000.00' THEN
        RAISE EXCEPTION 'FAIL 13: expense filters';
    END IF;

    -- 7. Accounts: everything went through the branch's cash drawer (made on first use): received 2898
    --    (the reversed payment is not money in), paid out 1700.
    r := app.report_accounts(NULL, v_today, v_today, NULL, 50, 0);
    IF jsonb_array_length(r->'accounts') <> 1 OR r->'accounts'->0->>'kind' <> 'cash' OR r->'totals'->>'in' <> '2898.00'
       OR r->'totals'->>'out' <> '1700.00' OR r->'totals'->>'closing' <> '1198.00' OR (r->>'total')::int <> 3
       OR r->'entries'->2->>'balance' <> '1198.00' OR r->'days'->0->>'net' <> '1198.00' THEN
        RAISE EXCEPTION 'FAIL 14: accounts %', r;
    END IF;
    r := app.report_sales_book(NULL, v_today, v_today);
    IF r->'byAccount'->0->>'amount' <> '2898.00' OR r->'months'->0->>'total' <> '2898.00' THEN RAISE EXCEPTION 'FAIL 14b: sales by account / month %', r; END IF;

    -- 8. Payroll: per branch; months worked out live say so.
    PERFORM app.pay_settings_save(v_kim, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '30000'));
    r := app.report_payroll_book(a.branch_id, v_today, v_today);
    IF jsonb_array_length(r->'people') <> 1 OR r->'people'->0->>'name' <> 'Kim Lee' OR NOT (r->'people'->0->>'estimated')::boolean
       OR r->'months'->0->>'status' <> 'estimate' OR r->'totals'->>'gross' <> r->'people'->0->>'gross' THEN
        RAISE EXCEPTION 'FAIL 15: payroll book %', r;
    END IF;
    BEGIN PERFORM app.report_payroll_book(NULL, v_today, v_today); RAISE EXCEPTION 'FAIL 16: payroll without a branch';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    r := app.report_payroll_book(a.branch_id, v_today - 400, v_today);   -- 14 months asked: the latest 12 are shown
    IF (r->'head'->>'from')::date <> (date_trunc('month', v_today) - interval '11 months')::date THEN
        RAISE EXCEPTION 'FAIL 17: more than 12 months %', r->'head';
    END IF;
    BEGIN PERFORM app.report_payroll_book(a.branch_id, v_today, v_today - 1); RAISE EXCEPTION 'FAIL 17b: reversed range';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- 9. Menu prices that include tax: net sales leave the tax out, item sales stay at menu prices.
    PERFORM app.tax_settings_save((app.tax_settings_get()->>'version')::int, true, 'NTN', '1234567-8',
        '[{"name":"Service","kind":"charge","rate":"10"},{"name":"GST","kind":"tax","rate":"16"}]'::jsonb);
    v_t := app.table_create(a.branch_id, v_area, 'A4', 4, 'qr24a_' || v_rand || 'a4');
    PERFORM app.staff_place_order(v_t, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_karahi, 'quantity', 1)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'A4';
    bill := app.bill_generate(v_session);
    PERFORM app.payment_record((bill->>'id')::uuid, bill->>'total', bill->>'total', gen_random_uuid());
    r := app.report_pnl(NULL, v_today, v_today);
    IF bill->>'total' <> '1100.00' OR r->'income'->>'netSales' <> '3162.07' OR r->'income'->>'taxCollected' <> '505.93'
       OR r->'income'->>'grossReceipts' <> '3998.00' THEN
        RAISE EXCEPTION 'FAIL 18: tax-inclusive income % / bill %', r->'income', bill;
    END IF;
    IF app.report_item_sales(NULL, v_today, v_today)->'totals'->>'amount' <> '3300.00' THEN RAISE EXCEPTION 'FAIL 19: items at menu prices'; END IF;

    -- 10. A range is checked; waiters see none of it.
    BEGIN PERFORM app.report_pnl(NULL, v_today, v_today - 1); RAISE EXCEPTION 'FAIL 20: reversed range';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.report_pnl(NULL, v_today, v_today); RAISE EXCEPTION 'FAIL 21: waiter saw profit and loss';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.report_bill_register(NULL, v_today, v_today, 'all', 50, 0); RAISE EXCEPTION 'FAIL 22: waiter saw the register';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.report_expense_book(NULL, v_today, v_today, NULL, NULL, 'all', 50, 0); RAISE EXCEPTION 'FAIL 23: waiter saw expenses';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.report_payroll_book(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 24: waiter saw payroll';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 11. Another restaurant sees nothing: not with our branch, not with "all branches".
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.report_pnl(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 25: cross-tenant profit and loss';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_sales_book(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 26: cross-tenant sales';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_item_sales(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 27: cross-tenant items';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_tax(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 28: cross-tenant tax';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_bill_register(a.branch_id, v_today, v_today, 'all', 50, 0); RAISE EXCEPTION 'FAIL 29: cross-tenant register';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_expense_book(a.branch_id, v_today, v_today, NULL, NULL, 'all', 50, 0); RAISE EXCEPTION 'FAIL 30: cross-tenant expenses';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_payroll_book(a.branch_id, v_today, v_today); RAISE EXCEPTION 'FAIL 31: cross-tenant payroll';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.report_accounts(a.branch_id, v_today, v_today, NULL, 50, 0); RAISE EXCEPTION 'FAIL 32: cross-tenant accounts';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF app.report_pnl(NULL, v_today, v_today)->'income'->>'grossReceipts' <> '0'
       OR (app.report_bill_register(NULL, v_today, v_today, 'all', 50, 0)->>'total')::int <> 0
       OR app.report_expense_book(NULL, v_today, v_today, NULL, NULL, 'all', 50, 0)->'totals'->>'amount' <> '0'
       OR jsonb_array_length(app.report_accounts(NULL, v_today, v_today, NULL, 50, 0)->'accounts') <> 0
       OR app.report_item_sales(NULL, v_today, v_today)->'totals'->>'amount' <> '0'
       OR app.report_tax(NULL, v_today, v_today)->'totals'->>'tax' <> '0'
       OR (app.report_sales_book(NULL, v_today, v_today)->'voided'->>'count')::int <> 0
       OR app.report_pnl(NULL, v_today, v_today)->'head'->>'restaurant' <> 'Other T24' THEN
        RAISE EXCEPTION 'FAIL 33: another restaurant sees our numbers';
    END IF;

    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
