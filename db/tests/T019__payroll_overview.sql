-- =============================================================================
-- Payroll home page (app.payroll_overview). Run AS THE API ROLE. Leaves no data.
--   * the current month shows people on pay and live totals
--   * to-do counts pending leave, people with no pay, approved-not-paid runs
--   * staff without payroll.manage are refused; another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; cur jsonb; v_ali uuid; v_kim uuid;
    v_period date := date_trunc('month', (now() AT TIME ZONE 'UTC')::date)::date;
    v_year int := extract(year FROM (now() AT TIME ZONE 'UTC'))::int;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Overview Cafe', 'overview-cafe-t19', 'PKR', 'Ov', 'ov@t019.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T19', 'other-t19', 'USD', 'Ob', 'ob@t019.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_ali := (app.staff_invite('ali@t019.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t19-a'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t19-a'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    v_kim := (app.staff_invite('kim@t019.test', 'Kim Lee', 'cashier', ARRAY[a.branch_id], sha256('t19-k'), now() + interval '1 day')->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t19-k'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM app.pay_settings_save(v_kim, NULL, jsonb_build_object('branchId', a.branch_id, 'payType', 'monthly', 'rate', '30000'));
    PERFORM app.pay_adjustment_add(v_kim, v_period, 'deduction', '500', 'Broken glass', NULL, gen_random_uuid());

    -- 1. The current month: Kim on pay, the deduction counted; Ali (and the owner) have no pay set.
    r := app.payroll_overview(a.branch_id, v_year);
    SELECT m INTO cur FROM jsonb_array_elements(r->'months') m WHERE (m->>'current')::boolean;
    IF cur IS NULL OR (cur->>'people')::int <> 1 OR (cur->>'deductions')::numeric <> 500 OR cur->>'status' <> 'draft' THEN
        RAISE EXCEPTION 'FAIL 1: current month %', cur;
    END IF;
    IF (r->'staff'->>'onPayroll')::int <> 1 OR (r->'staff'->>'withoutPay')::int <> 2 OR (r->'staff'->>'monthly')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 2: staff %', r->'staff';
    END IF;

    -- 2. Pending leave shows on the to-do list.
    PERFORM set_config('app.user_id', v_ali::text, true);
    PERFORM app.leave_request(a.branch_id, 'paid', v_period + 20, v_period + 20, NULL);
    BEGIN PERFORM app.payroll_overview(a.branch_id, v_year); RAISE EXCEPTION 'FAIL 3: a waiter saw payroll';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF (app.payroll_overview(a.branch_id, v_year)->'todo'->>'pendingLeave')::int <> 1 THEN RAISE EXCEPTION 'FAIL 4: pending leave'; END IF;

    -- 3. Years that have not started are refused.
    BEGIN PERFORM app.payroll_overview(a.branch_id, v_year + 1); RAISE EXCEPTION 'FAIL 5: future year';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    -- 4. Another restaurant sees nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.payroll_overview(a.branch_id, v_year); RAISE EXCEPTION 'FAIL 6: cross-tenant overview';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.payroll_overview(b.branch_id, v_year)->'todo'->'toPay') <> 0 THEN RAISE EXCEPTION 'FAIL 7: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
