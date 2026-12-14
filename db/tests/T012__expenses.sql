-- =============================================================================
-- Expense tracker. Run AS THE API ROLE. Leaves no data.
--   * paid in full / partly paid / on credit (credit needs a supplier)
--   * supplier advances: given, used on a bill, cannot be overdrawn,
--     cannot be voided once used, come back when the bill is voided
--   * no overpaying, amount never below what is paid, double taps = one row
--   * list summary + filters, supplier balances, report totals
--   * another restaurant sees and changes nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; x jsonb; v_today date := (now() AT TIME ZONE 'UTC')::date;
    v_sup uuid; v_sup2 uuid; v_cash uuid; v_part uuid; v_credit uuid; v_adv_exp uuid; v_key uuid := gen_random_uuid();
    v_adv_pay uuid;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Spend Cafe', 'spend-cafe-t12', 'PKR', 'Sa', 'sa@t012.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T12', 'other-t12', 'USD', 'Ob', 'ob@t012.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    v_sup  := (app.supplier_save(NULL, NULL, 'Fresh Veg Co', '0300-1111111', NULL)->>'id')::uuid;
    v_sup2 := (app.supplier_save(NULL, NULL, 'Gas Agency', NULL, NULL)->>'id')::uuid;
    BEGIN PERFORM app.supplier_save(NULL, NULL, 'fresh veg co', NULL, NULL); RAISE EXCEPTION 'FAIL 1: duplicate supplier name';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;

    -- 1. Paid in full (cash); category created on first use, reused case-insensitively.
    r := app.expense_create(a.branch_id, jsonb_build_object('category', 'Groceries', 'amount', '1500', 'paidNow', '1500',
                                                            'method', 'cash', 'description', 'Milk and eggs'), v_key);
    v_cash := (r->>'id')::uuid;
    IF r->>'status' <> 'paid' OR (r->>'due')::numeric <> 0 THEN RAISE EXCEPTION 'FAIL 2: cash expense %', r; END IF;
    -- same key again = same expense
    r := app.expense_create(a.branch_id, jsonb_build_object('category', 'Groceries', 'amount', '1500', 'paidNow', '1500'), v_key);
    IF (r->>'id')::uuid <> v_cash OR NOT (r->>'duplicate')::boolean THEN RAISE EXCEPTION 'FAIL 3: idempotency'; END IF;

    -- 2. Partly paid, rest on credit with the supplier.
    r := app.expense_create(a.branch_id, jsonb_build_object('category', 'groceries', 'supplierId', v_sup, 'amount', '10000',
                                                            'paidNow', '4000', 'method', 'bank', 'dueDate', v_today + 7), gen_random_uuid());
    v_part := (r->>'id')::uuid;
    IF r->>'status' <> 'partial' OR (r->>'due')::numeric <> 6000 OR r->>'category' <> 'Groceries' THEN
        RAISE EXCEPTION 'FAIL 4: partial %', r;
    END IF;
    IF jsonb_array_length(app.expense_categories()) <> 1 THEN RAISE EXCEPTION 'FAIL 5: category reused'; END IF;

    -- 3. Credit without a supplier is refused; with one it is owed in full.
    BEGIN PERFORM app.expense_create(a.branch_id, jsonb_build_object('category', 'Gas', 'amount', '3000'), gen_random_uuid());
        RAISE EXCEPTION 'FAIL 6: credit without supplier';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    r := app.expense_create(a.branch_id, jsonb_build_object('category', 'Gas', 'supplierId', v_sup2, 'amount', '3000',
                                                            'dueDate', v_today - 1), gen_random_uuid());
    v_credit := (r->>'id')::uuid;
    IF r->>'status' <> 'unpaid' OR NOT (r->>'overdue')::boolean THEN RAISE EXCEPTION 'FAIL 7: credit %', r; END IF;

    -- 4. No overpaying: on create and on pay.
    BEGIN PERFORM app.expense_create(a.branch_id, jsonb_build_object('category', 'Gas', 'amount', '100', 'paidNow', '150'), gen_random_uuid());
        RAISE EXCEPTION 'FAIL 8: overpaid on create';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    BEGIN PERFORM app.expense_pay(v_part, '6000.01', 'cash', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 9: overpaid';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 5. Pay part of the credit, then the rest; a repeated key pays once.
    v_key := gen_random_uuid();
    PERFORM app.expense_pay(v_credit, '1000', 'cash', NULL, 'First instalment', v_key);
    r := app.expense_pay(v_credit, '1000', 'cash', NULL, 'First instalment', v_key);
    IF (r->>'paid')::numeric <> 1000 OR NOT (r->>'duplicate')::boolean THEN RAISE EXCEPTION 'FAIL 10: pay twice %', r; END IF;
    r := app.expense_pay(v_credit, '2000', 'wallet', NULL, NULL, gen_random_uuid());
    IF r->>'status' <> 'paid' THEN RAISE EXCEPTION 'FAIL 11: settled %', r; END IF;

    -- 6. The amount cannot go below what is paid.
    BEGIN PERFORM app.expense_update(v_part, (app.expense_get(v_part)->>'version')::int,
              jsonb_build_object('category', 'Groceries', 'supplierId', v_sup, 'amount', '3000'));
        RAISE EXCEPTION 'FAIL 12: amount below paid';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    r := app.expense_update(v_part, (app.expense_get(v_part)->>'version')::int,
             jsonb_build_object('category', 'Vegetables', 'supplierId', v_sup, 'amount', '9000', 'description', 'Weekly veg'));
    IF (r->>'due')::numeric <> 5000 OR r->>'category' <> 'Vegetables' THEN RAISE EXCEPTION 'FAIL 13: update %', r; END IF;
    BEGIN PERFORM app.expense_update(v_part, 1, jsonb_build_object('category', 'Vegetables', 'supplierId', v_sup, 'amount', '9000'));
        RAISE EXCEPTION 'FAIL 14: stale version';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;

    -- 7. Advances: give 5000, use 2000 on a new bill, the rest pays part of the old one.
    x := app.supplier_advance(a.branch_id, v_sup, '5000', 'cash', NULL, 'Advance for the month', gen_random_uuid());
    IF (x->>'advance')::numeric <> 5000 THEN RAISE EXCEPTION 'FAIL 15: advance %', x; END IF;
    SELECT (e->>'id')::uuid INTO v_adv_pay FROM jsonb_array_elements(x->'entries') e WHERE e->>'type' = 'advance';
    r := app.expense_create(a.branch_id, jsonb_build_object('category', 'Vegetables', 'supplierId', v_sup, 'amount', '2500',
                                                            'fromAdvance', '2000', 'paidNow', '500'), gen_random_uuid());
    v_adv_exp := (r->>'id')::uuid;
    IF r->>'status' <> 'paid' OR (r->>'advanceAvailable')::numeric <> 3000 THEN RAISE EXCEPTION 'FAIL 16: use advance %', r; END IF;
    BEGIN PERFORM app.expense_pay(v_part, '3500', 'advance', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 17: overdrawn advance';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    r := app.expense_pay(v_part, '3000', 'advance', NULL, NULL, gen_random_uuid());
    IF (r->>'due')::numeric <> 2000 OR (r->>'advanceAvailable')::numeric <> 0 THEN RAISE EXCEPTION 'FAIL 18: pay from advance %', r; END IF;
    -- a used advance cannot be voided
    BEGIN PERFORM app.expense_payment_void(v_adv_pay, 'Entered twice'); RAISE EXCEPTION 'FAIL 19: void used advance';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    -- the supplier cannot change once payments exist
    BEGIN PERFORM app.expense_update(v_part, (app.expense_get(v_part)->>'version')::int,
              jsonb_build_object('category', 'Vegetables', 'supplierId', v_sup2, 'amount', '9000'));
        RAISE EXCEPTION 'FAIL 20: supplier change after payment';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 8. Voiding the bill paid from the advance gives that advance back.
    PERFORM app.expense_void(v_adv_exp, 'Supplier took the goods back');
    r := app.expense_get(v_adv_exp);
    IF r->>'status' <> 'void' OR (r->>'advanceAvailable')::numeric <> 2000 THEN RAISE EXCEPTION 'FAIL 21: void returns advance %', r; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(r->'payments') p WHERE p->>'voidedAt' IS NULL) THEN RAISE EXCEPTION 'FAIL 22: payments left live'; END IF;
    BEGIN PERFORM app.expense_pay(v_adv_exp, '1', 'cash', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 23: pay voided';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;

    -- 9. Supplier balances: owes 2000 on the partial bill, holds 2000 advance; cannot be archived.
    SELECT s INTO x FROM jsonb_array_elements(app.suppliers_list(a.branch_id)) s WHERE s->>'name' = 'Fresh Veg Co';
    IF (x->>'owed')::numeric <> 2000 OR (x->>'advance')::numeric <> 2000 OR (x->>'openBills')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 24: supplier balances %', x;
    END IF;
    BEGIN PERFORM app.supplier_archive(v_sup); RAISE EXCEPTION 'FAIL 25: archive with balance';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    PERFORM app.supplier_archive(v_sup2);
    IF jsonb_array_length(app.suppliers_list(a.branch_id)) <> 1 THEN RAISE EXCEPTION 'FAIL 26: archived still listed'; END IF;
    IF jsonb_array_length(app.supplier_ledger(v_sup, a.branch_id)->'open') <> 1 THEN RAISE EXCEPTION 'FAIL 27: ledger open bills'; END IF;

    -- 10. List: summary ignores the voided one; filters and search.
    r := app.expenses_list(a.branch_id, v_today, v_today, NULL, NULL, NULL, NULL, 50, 0);
    IF (r->'summary'->>'count')::int <> 3 OR (r->'summary'->>'spent')::numeric <> 13500
       OR (r->'summary'->>'owed')::numeric <> 2000 OR (r->'summary'->>'void')::int <> 1 OR (r->>'total')::int <> 4 THEN
        RAISE EXCEPTION 'FAIL 28: list summary %', r->'summary';
    END IF;
    IF (app.expenses_list(a.branch_id, v_today, v_today, 'owed', NULL, NULL, NULL, 50, 0)->>'total')::int <> 1
       OR (app.expenses_list(a.branch_id, v_today, v_today, NULL, 'weekly', NULL, NULL, 50, 0)->>'total')::int <> 1
       OR (app.expenses_list(a.branch_id, v_today, v_today, NULL, 'fresh veg', NULL, NULL, 50, 0)->>'total')::int <> 2
       OR (app.expenses_list(a.branch_id, v_today, v_today, NULL, NULL, NULL, v_sup, 50, 0)->>'total')::int <> 2
       OR jsonb_array_length(app.expenses_list(a.branch_id, v_today, v_today, NULL, NULL, NULL, NULL, 2, 0)->'items') <> 2 THEN
        RAISE EXCEPTION 'FAIL 29: filters';
    END IF;

    -- 11. Report: spent 13500; paid out = 1500 + 4000 + 1000 + 2000 (+ advance 5000) = 13500; owed 2000; advance 2000.
    r := app.report_expenses(a.branch_id, v_today, v_today);
    IF (r->>'spent')::numeric <> 13500 OR (r->>'paidOut')::numeric <> 13500 OR (r->>'advancesGiven')::numeric <> 5000
       OR (r->>'owedNow')::numeric <> 2000 OR (r->>'advanceNow')::numeric <> 2000
       OR (r->'byMethod'->>'cash')::numeric <> 7500 OR jsonb_array_length(r->'byCategory') <> 3
       OR (r->>'sales') IS NULL THEN
        RAISE EXCEPTION 'FAIL 30: report %', r;
    END IF;

    -- 12. Another restaurant sees and changes nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.expense_get(v_part); RAISE EXCEPTION 'FAIL 31: cross-tenant get';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.expenses_list(a.branch_id, v_today, v_today, NULL, NULL, NULL, NULL, 50, 0); RAISE EXCEPTION 'FAIL 32: cross-tenant list';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.expense_pay(v_part, '1', 'cash', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 33: cross-tenant pay';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.expense_void(v_part, 'not mine'); RAISE EXCEPTION 'FAIL 34: cross-tenant void';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.supplier_advance(b.branch_id, v_sup, '10', 'cash', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 35: cross-tenant supplier';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.supplier_ledger(v_sup, b.branch_id); RAISE EXCEPTION 'FAIL 36: cross-tenant ledger';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.expense_payment_void(v_adv_pay, 'not mine'); RAISE EXCEPTION 'FAIL 37: cross-tenant payment void';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.expense_create(b.branch_id, jsonb_build_object('category', 'Gas', 'supplierId', v_sup, 'amount', '10'), gen_random_uuid());
        RAISE EXCEPTION 'FAIL 38: cross-tenant supplier on create';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.suppliers_list(b.branch_id)) <> 0 OR jsonb_array_length(app.expense_categories()) <> 0
       OR (app.report_expenses(NULL, v_today, v_today)->>'spent')::numeric <> 0 THEN
        RAISE EXCEPTION 'FAIL 39: leak';
    END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
