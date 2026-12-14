-- =============================================================================
-- Leave and "My pay". Run AS THE API ROLE. Leaves no data.
--   * staff ask for leave; overlaps refused; cancel while pending
--   * a branch manager approves (never their own), runs payroll for staff
--     below them, cannot change their own pay or the owner's
--   * paid leave pays daily staff; unpaid leave comes off a monthly salary
--   * approved payroll locks the month's leave
--   * staff see only their own payslips; another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; x jsonb; v_ali uuid; v_kim uuid; v_mo uuid; l1 jsonb; l2 jsonb; l3 jsonb;
    v_period date := date_trunc('month', (now() AT TIME ZONE 'UTC')::date)::date;
    v_mdays int; v_slip_ali uuid; v_slip_kim uuid;
BEGIN
    v_mdays := (v_period + interval '1 month' - interval '1 day')::date - v_period + 1;
    SELECT * INTO a FROM sys.auth_register_tenant('Leave Cafe', 'leave-cafe-t16', 'PKR', 'Le', 'le@t016.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T16', 'other-t16', 'USD', 'Ob', 'ob@t016.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_ali := (app.staff_invite('ali@t016.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t16-a'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t16-a'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    v_kim := (app.staff_invite('kim@t016.test', 'Kim Lee', 'cashier', ARRAY[a.branch_id], sha256('t16-k'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t16-k'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    v_mo := (app.staff_invite('mo@t016.test', 'Mo Manager', 'branch_manager', ARRAY[a.branch_id], sha256('t16-m'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t16-m'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM app.pay_settings_save(v_mo, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '90000'));

    -- 1. A branch manager runs pay for staff below them, never their own or the owner's.
    PERFORM set_config('app.user_id', v_mo::text, true);
    PERFORM app.pay_settings_save(v_ali, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'daily', 'rate', '1000'));
    PERFORM app.pay_settings_save(v_kim, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '31000'));
    BEGIN PERFORM app.pay_settings_save(v_mo, 1, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '999999'));
        RAISE EXCEPTION 'FAIL 1: manager raised own pay';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.pay_adjustment_add(v_mo, v_period, 'bonus', '5000', NULL, NULL, gen_random_uuid()); RAISE EXCEPTION 'FAIL 2: own bonus';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.pay_settings_save(a.user_id, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '1'));
        RAISE EXCEPTION 'FAIL 3: manager set the owner''s pay';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 2. Staff ask for leave: Ali 2 paid days, Kim 3 unpaid days; overlaps refused; cancel while pending.
    PERFORM set_config('app.user_id', v_ali::text, true);
    l1 := app.leave_request(a.branch_id, 'paid', v_period, v_period + 1, 'Family wedding');
    BEGIN PERFORM app.leave_request(a.branch_id, 'sick', v_period + 1, v_period + 2, NULL); RAISE EXCEPTION 'FAIL 4: overlapping leave';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    l3 := app.leave_request(a.branch_id, 'unpaid', v_period + 10, v_period + 10, NULL);
    PERFORM app.leave_cancel((l3->>'id')::uuid);
    IF (SELECT count(*) FROM jsonb_array_elements(app.my_pay()->'leave') e WHERE e->>'status' = 'cancelled') <> 1 THEN
        RAISE EXCEPTION 'FAIL 5: cancel';
    END IF;
    PERFORM set_config('app.user_id', v_kim::text, true);
    l2 := app.leave_request(a.branch_id, 'unpaid', v_period + 3, v_period + 5, NULL);
    PERFORM set_config('app.user_id', v_mo::text, true);
    x := app.leave_request(a.branch_id, 'paid', v_period + 6, v_period + 6, NULL);

    -- 3. The manager approves others' leave, never their own.
    IF jsonb_array_length(app.leave_list(a.branch_id)->'pending') <> 3 THEN RAISE EXCEPTION 'FAIL 6: pending list'; END IF;
    PERFORM app.leave_decide((l1->>'id')::uuid, (l1->>'version')::int, true, NULL);
    PERFORM app.leave_decide((l2->>'id')::uuid, (l2->>'version')::int, true, 'OK');
    BEGIN PERFORM app.leave_decide((x->>'id')::uuid, (x->>'version')::int, true, NULL); RAISE EXCEPTION 'FAIL 7: approved own leave';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.leave_decide((l1->>'id')::uuid, (l1->>'version')::int, false, NULL); RAISE EXCEPTION 'FAIL 8: decided twice';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;

    -- 4. Payroll: Ali paid for 2 leave days; Kim loses 3 days of salary.
    r := app.payroll(a.branch_id, v_period);
    SELECT p INTO x FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Ali Raza';
    IF (x->>'paidLeaveDays')::int <> 2 OR (x->>'leavePay')::numeric <> 2000 THEN RAISE EXCEPTION 'FAIL 9: paid leave %', x; END IF;
    SELECT p INTO x FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Kim Lee';
    IF (x->>'unpaidLeaveDays')::int <> 3 OR (x->>'leaveDeduction')::numeric <> round(31000.0 / v_mdays * 3, 2)
       OR (x->>'net')::numeric <> 31000 - round(31000.0 / v_mdays * 3, 2) THEN
        RAISE EXCEPTION 'FAIL 10: unpaid leave %', x;
    END IF;

    -- 5. Approved payroll locks the month's leave.
    r := app.payroll_approve(a.branch_id, v_period);
    BEGIN PERFORM app.leave_add_for(v_kim, a.branch_id, 'sick', v_period + 8, v_period + 8, NULL); RAISE EXCEPTION 'FAIL 11: locked month';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    SELECT (p->>'slipId')::uuid INTO v_slip_ali FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Ali Raza';
    SELECT (p->>'slipId')::uuid INTO v_slip_kim FROM jsonb_array_elements(r->'people') p WHERE p->>'name' = 'Kim Lee';
    IF (app.payslip(v_slip_kim)->>'unpaidLeaveDays')::int <> 3 THEN RAISE EXCEPTION 'FAIL 12: leave on the payslip'; END IF;

    -- 6. Staff see their own payslip only.
    PERFORM set_config('app.user_id', v_ali::text, true);
    r := app.my_pay();
    IF jsonb_array_length(r->'payslips') <> 1 OR (app.my_payslip(v_slip_ali)->>'leavePay')::numeric <> 2000 THEN
        RAISE EXCEPTION 'FAIL 13: my pay %', r;
    END IF;
    BEGIN PERFORM app.my_payslip(v_slip_kim); RAISE EXCEPTION 'FAIL 14: saw someone else''s payslip';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.leave_list(a.branch_id); RAISE EXCEPTION 'FAIL 15: waiter saw everyone''s leave';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 7. Another restaurant sees and changes nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.leave_list(a.branch_id); RAISE EXCEPTION 'FAIL 16: cross-tenant leave';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.leave_decide((l2->>'id')::uuid, 1, false, NULL); RAISE EXCEPTION 'FAIL 17: cross-tenant decision';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.my_payslip(v_slip_ali); RAISE EXCEPTION 'FAIL 18: cross-tenant payslip';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.my_pay()->'leave') <> 0 THEN RAISE EXCEPTION 'FAIL 19: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
