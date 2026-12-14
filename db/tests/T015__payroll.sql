-- =============================================================================
-- Payroll. Run AS THE API ROLE. Leaves no data.
--   * pay from shifts (daily), commission on their tables' paid bills,
--     a bonus per 5-star review, monthly salary
--   * bonus / deduction / advance (an advance is a Salaries expense at once)
--   * approve freezes the month; reopen; pay records Salaries expenses
--   * payslip; waiters cannot see payroll; another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; x jsonb; bill jsonb;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_qr text := 'qr15a_' || v_rand || 'abc';
    v_cat uuid; v_dish uuid; v_area uuid; v_t1 uuid; v_ali uuid; v_kim uuid; v_session uuid; v_adv uuid; v_run uuid; v_slip uuid;
    v_period date := date_trunc('month', (now() AT TIME ZONE 'UTC')::date)::date;
    v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Pay Cafe', 'pay-cafe-t15', 'PKR', 'Pa', 'pa@t015.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T15', 'other-t15', 'USD', 'Ob', 'ob@t015.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat  := app.category_create('Mains', NULL, 1);
    v_dish := (app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000'))->>'id')::uuid;
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    v_t1 := app.table_create(a.branch_id, v_area, 'A1', 4, v_qr);
    r := app.staff_invite('ali@t015.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t15-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t15-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('kim@t015.test', 'Kim Lee', 'cashier', ARRAY[a.branch_id], sha256('t15-kim'), now() + interval '1 day');
    v_kim := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t15-kim'), '$argon2id$v=19$m=65536,t=3,p=4$y');

    -- 1. Pay settings.
    PERFORM app.pay_settings_save(v_ali, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'daily', 'rate', '1000',
                                                                  'commissionPct', '2', 'fiveStarBonus', '100'));
    PERFORM app.pay_settings_save(v_kim, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '40000'));
    BEGIN PERFORM app.pay_settings_save(v_kim, 1, jsonb_build_object('branchId', a.branch_id, 'payType', 'weekly', 'rate', '1'));
        RAISE EXCEPTION 'FAIL 1: unknown pay type';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    IF (SELECT count(*) FROM jsonb_array_elements(app.pay_settings_list(a.branch_id)) e WHERE e->'pay' IS NOT NULL AND e->'pay' <> 'null') <> 2 THEN
        RAISE EXCEPTION 'FAIL 2: settings list';
    END IF;

    -- 2. Ali works a shift, serves table A1 (paid 5000), gets a 5-star review.
    PERFORM set_config('app.user_id', v_ali::text, true);
    PERFORM app.shift_start(a.branch_id);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.staff_place_order(v_t1, gen_random_uuid(), jsonb_build_array(jsonb_build_object('menuItemId', v_dish, 'quantity', 5)), NULL);
    SELECT (t->'session'->>'id')::uuid INTO v_session FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'A1';
    bill := app.bill_generate(v_session);
    PERFORM app.payment_record((bill->>'id')::uuid, bill->>'total', bill->>'total', gen_random_uuid());
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr, sha256('t15-g'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t15-g'));
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    PERFORM app.guest_review_submit(5, 5, 5, '{}', 'Lovely service');
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    -- Kitchen makes it, Ali serves it, the table closes.
    FOR x IN SELECT k FROM jsonb_array_elements(app.kitchen_board(a.branch_id)) k WHERE k->>'tableLabel' = 'A1' LOOP
        PERFORM app.ticket_set_status((x->>'id')::uuid, 'accepted');
        PERFORM app.ticket_set_status((x->>'id')::uuid, 'preparing');
        PERFORM app.ticket_set_status((x->>'id')::uuid, 'ready');
    END LOOP;
    PERFORM app.order_serve((o->>'id')::uuid) FROM jsonb_array_elements(app.orders_list(a.branch_id, 'active')) o WHERE o->>'tableLabel' = 'A1';
    PERFORM app.session_close(v_session);
    PERFORM set_config('app.user_id', v_ali::text, true);
    PERFORM app.shift_end(NULL);

    -- Waiters cannot see payroll.
    BEGIN PERFORM app.payroll(a.branch_id, v_period); RAISE EXCEPTION 'FAIL 3: waiter saw payroll';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', a.user_id::text, true);

    -- 3. Draft: Ali = 1 day x 1000 + 2% of 5000 + 100 for the 5-star review.
    r := app.payroll(a.branch_id, v_period);
    SELECT p INTO x FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Ali Raza';
    IF r->>'status' <> 'draft' OR (x->>'days')::int <> 1 OR (x->>'basePay')::numeric <> 1000 OR (x->>'commission')::numeric <> 100
       OR (x->>'ratingBonus')::numeric <> 100 OR (x->>'gross')::numeric <> 1200 THEN
        RAISE EXCEPTION 'FAIL 4: Ali draft %', x;
    END IF;

    -- 4. Adjustments: bonus for Ali; deduction and an advance for Kim (paid out now).
    PERFORM app.pay_adjustment_add(v_ali, v_period, 'bonus', '500', 'Busy weekend', NULL, gen_random_uuid());
    PERFORM app.pay_adjustment_add(v_kim, v_period, 'deduction', '200', 'Broken glass', NULL, gen_random_uuid());
    v_adv := app.pay_adjustment_add(v_kim, v_period, 'advance', '5000', 'Rent', 'cash', gen_random_uuid());
    BEGIN PERFORM app.pay_adjustment_add(v_kim, v_period, 'advance', '100', NULL, NULL, gen_random_uuid());
        RAISE EXCEPTION 'FAIL 5: advance without a method';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    IF (app.expenses_list(a.branch_id, v_today, v_today, NULL, 'salary advance', NULL, NULL, 50, 0)->>'total')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 6: advance should be an expense';
    END IF;
    r := app.payroll(a.branch_id, v_period);
    IF (SELECT (p->>'net')::numeric FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Ali Raza') <> 1700
       OR (SELECT (p->>'net')::numeric FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Kim Lee') <> 34800 THEN
        RAISE EXCEPTION 'FAIL 7: nets %', r->'people';
    END IF;

    -- 5. Approve freezes the month; nothing can be added; reopen to change.
    r := app.payroll_approve(a.branch_id, v_period);
    v_run := (r->'run'->>'id')::uuid;
    IF r->>'status' <> 'approved' OR (r->'totals'->>'net')::numeric <> 36500 THEN RAISE EXCEPTION 'FAIL 8: approve %', r->'totals'; END IF;
    BEGIN PERFORM app.pay_adjustment_add(v_ali, v_period, 'bonus', '1', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 9: locked month';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    BEGIN PERFORM app.payroll_approve(a.branch_id, v_period); RAISE EXCEPTION 'FAIL 10: approved twice';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    PERFORM app.payroll_reopen(v_run, 'Advance was a mistake');
    PERFORM app.pay_adjustment_void(v_adv, 'Entered by mistake');
    IF (app.expenses_list(a.branch_id, v_today, v_today, 'void', 'salary advance', NULL, NULL, 50, 0)->>'total')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 11: voided advance should void its expense';
    END IF;
    r := app.payroll_approve(a.branch_id, v_period);
    v_run := (r->'run'->>'id')::uuid;
    IF (r->'totals'->>'net')::numeric <> 41500 THEN RAISE EXCEPTION 'FAIL 12: re-approve %', r->'totals'; END IF;

    -- 6. Pay: each net amount becomes a Salaries expense.
    r := app.payroll_pay(v_run, (r->'run'->>'version')::int, 'bank', NULL);
    IF r->>'status' <> 'paid' THEN RAISE EXCEPTION 'FAIL 13: pay'; END IF;
    x := app.report_expenses(a.branch_id, v_today, v_today);
    IF (SELECT (c->>'amount')::numeric FROM jsonb_array_elements(x->'byCategory') c WHERE c->>'name' = 'Salaries') <> 41500
       OR (x->'byMethod'->>'bank')::numeric <> 41500 THEN
        RAISE EXCEPTION 'FAIL 14: salaries in the expense report %', x->'byCategory';
    END IF;
    BEGIN PERFORM app.payroll_reopen(v_run, 'Too late'); RAISE EXCEPTION 'FAIL 15: reopened a paid month';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    SELECT (p->>'slipId')::uuid INTO v_slip FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Ali Raza';
    x := app.payslip(v_slip);
    IF x->>'name' <> 'Ali Raza' OR (x->>'net')::numeric <> 1700 OR x->>'status' <> 'paid' THEN RAISE EXCEPTION 'FAIL 16: payslip %', x; END IF;

    -- 7. Another restaurant sees and changes nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.payroll(a.branch_id, v_period); RAISE EXCEPTION 'FAIL 17: cross-tenant payroll';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.payslip(v_slip); RAISE EXCEPTION 'FAIL 18: cross-tenant payslip';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.pay_settings_save(v_ali, NULL, jsonb_build_object('branchId', b.branch_id, 'payType', 'daily', 'rate', '1'));
        RAISE EXCEPTION 'FAIL 19: cross-tenant settings';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.pay_adjustment_add(v_ali, v_period, 'bonus', '1', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 20: cross-tenant bonus';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    IF jsonb_array_length(app.payroll(b.branch_id, v_period)->'people') <> 0 THEN RAISE EXCEPTION 'FAIL 21: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
