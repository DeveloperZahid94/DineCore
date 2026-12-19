-- =============================================================================
-- app.* payroll: pay settings, monthly pay sheet (from shifts), bonuses /
-- deductions / salary advances, approve -> pay, payslips.
--   payroll.manage   everything here (owners and admins by default)
-- A month is shown "draft" (worked out live) until it is approved; approving
-- freezes each person's payslip; paying records the net amounts as
-- "Salaries" expenses. Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app._month_label(p_period date) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT to_char(p_period, 'FMMonth YYYY') $$;
REVOKE EXECUTE ON FUNCTION app._month_label(date) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._check_period(p_period date, p_branch_id uuid) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_period IS NULL OR extract(day FROM p_period) <> 1
       OR p_period > date_trunc('month', app._branch_today(p_branch_id))::date
       OR p_period < date_trunc('month', app._branch_today(p_branch_id))::date - interval '3 years' THEN
        RAISE EXCEPTION 'Choose a month that has started' USING ERRCODE = 'DC400', HINT = 'bad_period';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._check_period(date, uuid) FROM dinecore_app;

-- Whose pay the caller may change: not their own (unless they are the owner),
-- and only people below them in branches they manage.
CREATE OR REPLACE FUNCTION app._assert_pay_target(p_user_id uuid) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_user_id = core.ctx_user_id() THEN
        IF (SELECT role_code FROM core.users WHERE id = core.ctx_user_id()) <> 'owner' THEN
            RAISE EXCEPTION 'You cannot change your own pay. Ask the owner.' USING ERRCODE = 'DC403', HINT = 'own_pay';
        END IF;
        RETURN;
    END IF;
    PERFORM app._assert_can_manage_user(p_user_id);
END $$;
REVOKE EXECUTE ON FUNCTION app._assert_pay_target(uuid) FROM dinecore_app;

-- One person's pay for a month, worked out from their shifts, tables and
-- adjustments. Closed shifts only (a shift still running is not paid yet).
CREATE OR REPLACE FUNCTION app._pay_calc(p_user_id uuid, p_period date) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    p core.staff_pay; v_tz text; v_end date := (p_period + interval '1 month')::date;
    v_days int; v_hours numeric; v_ot numeric; v_sales numeric; v_five int;
    v_bonus numeric; v_deduct numeric; v_adv numeric;
    v_base numeric; v_otpay numeric; v_comm numeric; v_rating numeric; v_gross numeric; v_due numeric;
    v_paid_leave int; v_unpaid_leave int; v_leave_pay numeric; v_leave_deduct numeric;
    v_month_days int := (date_trunc('month', p_period) + interval '1 month' - interval '1 day')::date - p_period + 1;
    v_from timestamptz; v_to timestamptz;
BEGIN
    SELECT * INTO p FROM core.staff_pay WHERE user_id = p_user_id;
    IF p.user_id IS NULL THEN RETURN NULL; END IF;
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p.branch_id;
    -- The month in branch-local time, as instants, so the filters can use an index (db/README.md).
    v_from := p_period::timestamp AT TIME ZONE v_tz;
    v_to   := v_end::timestamp AT TIME ZONE v_tz;

    WITH d AS (
        SELECT (sh.started_at AT TIME ZONE v_tz)::date AS day,
               sum(extract(epoch FROM sh.ended_at - sh.started_at)) / 3600 AS h
          FROM core.staff_shifts sh
         WHERE sh.user_id = p_user_id AND sh.ended_at IS NOT NULL
           AND sh.started_at >= v_from AND sh.started_at < v_to
         GROUP BY 1)
    SELECT count(*), coalesce(sum(h), 0),
           coalesce(sum(CASE WHEN p.overtime_after IS NULL THEN 0 ELSE greatest(h - p.overtime_after, 0) END), 0)
      INTO v_days, v_hours, v_ot FROM d;
    v_hours := round(v_hours, 2);
    v_ot := round(v_ot, 2);

    SELECT coalesce(sum(b.total), 0) INTO v_sales
      FROM core.bills b JOIN core.table_sessions s ON s.id = b.session_id
     WHERE s.waiter_id = p_user_id AND b.status = 'paid'
       AND b.paid_at >= v_from AND b.paid_at < v_to;
    SELECT count(*) INTO v_five
      FROM core.reviews r JOIN core.table_sessions s ON s.id = r.session_id
     WHERE s.waiter_id = p_user_id AND r.rating = 5
       AND r.created_at >= v_from AND r.created_at < v_to;
    SELECT coalesce(sum(amount) FILTER (WHERE kind = 'bonus'), 0), coalesce(sum(amount) FILTER (WHERE kind = 'deduction'), 0),
           coalesce(sum(amount) FILTER (WHERE kind = 'advance'), 0)
      INTO v_bonus, v_deduct, v_adv
      FROM core.pay_adjustments WHERE user_id = p_user_id AND period = p_period AND voided_at IS NULL;

    -- Approved leave days that fall in this month.
    SELECT coalesce(sum(greatest(least(l.end_date, v_end - 1) - greatest(l.start_date, p_period) + 1, 0))
                        FILTER (WHERE l.kind IN ('paid', 'sick')), 0),
           coalesce(sum(greatest(least(l.end_date, v_end - 1) - greatest(l.start_date, p_period) + 1, 0))
                        FILTER (WHERE l.kind = 'unpaid'), 0)
      INTO v_paid_leave, v_unpaid_leave
      FROM core.staff_leave l
     WHERE l.user_id = p_user_id AND l.status = 'approved' AND l.start_date < v_end AND l.end_date >= p_period;
    -- Paid leave: wages for daily / hourly staff (a salary already covers it).
    -- Unpaid leave: a monthly salary loses those days.
    v_leave_pay := round(CASE p.pay_type WHEN 'daily' THEN v_paid_leave * p.rate
                                         WHEN 'hourly' THEN v_paid_leave * coalesce(p.overtime_after, 8) * p.rate
                                         ELSE 0 END, 2);
    v_leave_deduct := round(CASE WHEN p.pay_type = 'monthly' THEN least(p.rate / v_month_days * v_unpaid_leave, p.rate) ELSE 0 END, 2);

    v_base := round(CASE p.pay_type WHEN 'monthly' THEN p.rate
                                    WHEN 'hourly' THEN (v_hours - v_ot) * p.rate
                                    ELSE v_days * p.rate END, 2);
    v_otpay := round(v_ot * coalesce(p.overtime_rate, CASE WHEN p.pay_type = 'hourly' THEN p.rate ELSE 0 END), 2);
    v_comm := round(v_sales * p.commission_pct / 100, 2);
    v_rating := round(v_five * p.five_star_bonus, 2);
    v_gross := v_base + v_otpay + v_comm + v_rating + v_bonus + v_leave_pay;
    v_due := v_gross - v_deduct - v_adv - v_leave_deduct;

    RETURN jsonb_build_object(
        'userId', p_user_id, 'payType', p.pay_type, 'rate', p.rate::text,
        'days', v_days, 'hours', v_hours, 'overtimeHours', v_ot,
        'basePay', v_base::text, 'overtimePay', v_otpay::text, 'commission', v_comm::text, 'ratingBonus', v_rating::text,
        'bonuses', v_bonus::text, 'deductions', v_deduct::text, 'advances', v_adv::text,
        'paidLeaveDays', v_paid_leave, 'unpaidLeaveDays', v_unpaid_leave,
        'leavePay', v_leave_pay::text, 'leaveDeduction', v_leave_deduct::text,
        'gross', v_gross::text, 'net', greatest(v_due, 0)::text, 'carried', greatest(-v_due, 0)::text,
        'detail', jsonb_build_object(
            'sales', v_sales::text, 'commissionPct', p.commission_pct::text, 'fiveStar', v_five,
            'fiveStarBonus', p.five_star_bonus::text, 'overtimeAfter', p.overtime_after,
            'overtimeRate', coalesce(p.overtime_rate, CASE WHEN p.pay_type = 'hourly' THEN p.rate END)::text,
            'adjustments', coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'kind', a.kind, 'amount', a.amount::text,
                                          'note', a.note, 'at', a.created_at) ORDER BY a.created_at)
                                     FROM core.pay_adjustments a
                                     WHERE a.user_id = p_user_id AND a.period = p_period AND a.voided_at IS NULL), '[]'),
            'leave', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', l.kind, 'from', l.start_date, 'to', l.end_date, 'note', l.note)
                                   ORDER BY l.start_date)
                               FROM core.staff_leave l WHERE l.user_id = p_user_id AND l.status = 'approved'
                                AND l.start_date < v_end AND l.end_date >= p_period), '[]')));
END $$;
REVOKE EXECUTE ON FUNCTION app._pay_calc(uuid, date) FROM dinecore_app;

-- A "Salaries" expense, paid in full now (advances and paid salaries).
DROP FUNCTION IF EXISTS app._salary_expense(uuid, date, numeric, text, text, text);
CREATE OR REPLACE FUNCTION app._salary_expense(p_branch_id uuid, p_day date, p_amount numeric, p_method text,
                                               p_description text, p_reference text, p_account_id uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE e core.expenses;
BEGIN
    INSERT INTO core.expenses (tenant_id, branch_id, category_id, expense_date, description, reference, amount, idempotency_key, created_by)
    VALUES (core.ctx_tenant_id(), p_branch_id, app._expense_category('Salaries'), p_day, left(p_description, 300),
            left(p_reference, 60), p_amount, uuidv7(), core.ctx_user_id())
    RETURNING * INTO e;
    PERFORM app._expense_add_payment(e, p_amount, p_method, p_day, NULL, uuidv7(), p_account_id);
    RETURN e.id;
END $$;
REVOKE EXECUTE ON FUNCTION app._salary_expense(uuid, date, numeric, text, text, text, uuid) FROM dinecore_app;

-- ---------------------------------------------------------------- pay settings

-- Everyone who could be on this branch's payroll, with their pay settings.
CREATE OR REPLACE FUNCTION app.pay_settings_list(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
                'userId', u.id, 'name', u.full_name, 'role', u.role_code, 'roleName', r.name, 'status', u.status,
                'pay', CASE WHEN sp.user_id IS NULL THEN NULL ELSE jsonb_build_object(
                    'branchId', sp.branch_id, 'payType', sp.pay_type, 'rate', sp.rate::text,
                    'overtimeAfter', sp.overtime_after, 'overtimeRate', sp.overtime_rate::text,
                    'commissionPct', sp.commission_pct::text, 'fiveStarBonus', sp.five_star_bonus::text,
                    'paidLeavePerYear', sp.paid_leave_per_year, 'version', sp.version) END)
                ORDER BY r.rank, u.full_name)
              FROM core.users u JOIN core.roles r ON r.code = u.role_code
              LEFT JOIN core.staff_pay sp ON sp.user_id = u.id
             WHERE u.archived_at IS NULL
               AND (sp.branch_id = p_branch_id
                    OR (sp.user_id IS NULL AND (u.role_code IN ('owner', 'admin')
                        OR EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = p_branch_id))))), '[]');
END $$;

-- Set how someone is paid. doc: branchId, payType, rate, overtimeAfter,
-- overtimeRate, commissionPct, fiveStarBonus. p_version NULL = first time.
CREATE OR REPLACE FUNCTION app.pay_settings_save(p_user_id uuid, p_version int, p_doc jsonb)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid := nullif(p_doc->>'branchId', '')::uuid; v_version int; v_old core.staff_pay;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    PERFORM core.assert_branch(v_branch);
    IF NOT EXISTS (SELECT 1 FROM core.users WHERE id = p_user_id AND archived_at IS NULL) THEN
        RAISE EXCEPTION 'Staff member not found' USING ERRCODE = 'DC404';
    END IF;
    PERFORM app._assert_pay_target(p_user_id);
    SELECT * INTO v_old FROM core.staff_pay WHERE user_id = p_user_id FOR UPDATE;
    BEGIN
        IF v_old.user_id IS NULL THEN
            INSERT INTO core.staff_pay (user_id, tenant_id, branch_id, pay_type, rate, overtime_after, overtime_rate, commission_pct, five_star_bonus,
                                        paid_leave_per_year)
            VALUES (p_user_id, core.ctx_tenant_id(), v_branch, p_doc->>'payType', app._expense_money(p_doc->>'rate', 'the rate'),
                    nullif(p_doc->>'overtimeAfter', '')::numeric, nullif(p_doc->>'overtimeRate', '')::numeric,
                    coalesce(nullif(p_doc->>'commissionPct', '')::numeric, 0), coalesce(nullif(p_doc->>'fiveStarBonus', '')::numeric, 0),
                    coalesce(nullif(p_doc->>'paidLeavePerYear', '')::numeric, 0))
            RETURNING version INTO v_version;
        ELSE
            UPDATE core.staff_pay SET branch_id = v_branch, pay_type = p_doc->>'payType',
                   rate = app._expense_money(p_doc->>'rate', 'the rate'),
                   overtime_after = nullif(p_doc->>'overtimeAfter', '')::numeric,
                   overtime_rate = nullif(p_doc->>'overtimeRate', '')::numeric,
                   commission_pct = coalesce(nullif(p_doc->>'commissionPct', '')::numeric, 0),
                   five_star_bonus = coalesce(nullif(p_doc->>'fiveStarBonus', '')::numeric, 0),
                   paid_leave_per_year = coalesce(nullif(p_doc->>'paidLeavePerYear', '')::numeric, 0)
             WHERE user_id = p_user_id AND version = p_version
            RETURNING version INTO v_version;
            IF v_version IS NULL THEN
                RAISE EXCEPTION 'These pay settings were changed by someone else. Reload and try again.'
                    USING ERRCODE = 'DC409', HINT = 'version_conflict';
            END IF;
        END IF;
    EXCEPTION
        WHEN check_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
            RAISE EXCEPTION 'Check the pay settings: rates of 0 or more, overtime after 1–24 hours, commission up to 50%%'
                USING ERRCODE = 'DC400', HINT = 'invalid_pay';
    END;
    -- Salaries are sensitive: the audit records that pay changed, not the amounts.
    PERFORM core.audit('payroll.settings_saved', 'user', p_user_id,
        jsonb_build_object('payType', p_doc->>'payType', 'changed', v_old.user_id IS NOT NULL), v_branch);
    RETURN v_version;
END $$;

-- ---------------------------------------------------------------- adjustments

-- Bonus / deduction / salary advance for a month. An advance is paid out now
-- (recorded as a Salaries expense) and taken off that month's pay.
DROP FUNCTION IF EXISTS app.pay_adjustment_add(uuid, date, text, text, text, text, uuid);
CREATE OR REPLACE FUNCTION app.pay_adjustment_add(p_user_id uuid, p_period date, p_kind text, p_amount text, p_note text,
                                                  p_method text, p_key uuid, p_account_id uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE p core.staff_pay; v_id uuid; v_amount numeric; v_exp uuid; v_name text;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    SELECT id INTO v_id FROM core.pay_adjustments WHERE idempotency_key = p_key;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
    SELECT * INTO p FROM core.staff_pay WHERE user_id = p_user_id;
    IF p.user_id IS NULL THEN
        RAISE EXCEPTION 'Set this person''s pay first' USING ERRCODE = 'DC422', HINT = 'no_pay_settings';
    END IF;
    PERFORM core.assert_branch(p.branch_id);
    PERFORM app._assert_pay_target(p_user_id);
    PERFORM app._check_period(p_period, p.branch_id);
    IF EXISTS (SELECT 1 FROM core.pay_runs WHERE branch_id = p.branch_id AND period = p_period) THEN
        RAISE EXCEPTION 'This month''s payroll is approved. Reopen it to make changes.' USING ERRCODE = 'DC422', HINT = 'payroll_locked';
    END IF;
    IF p_kind NOT IN ('bonus', 'deduction', 'advance') THEN
        RAISE EXCEPTION 'Choose bonus, deduction or advance' USING ERRCODE = 'DC400', HINT = 'bad_kind';
    END IF;
    v_amount := app._expense_money(p_amount, 'the amount');
    IF v_amount <= 0 THEN RAISE EXCEPTION 'Enter an amount above zero' USING ERRCODE = 'DC400', HINT = 'bad_amount'; END IF;
    IF p_kind = 'advance' THEN
        IF p_account_id IS NULL AND (p_method IS NULL OR p_method NOT IN ('cash', 'bank', 'card', 'wallet')) THEN
            RAISE EXCEPTION 'Choose the account the advance was paid from' USING ERRCODE = 'DC400', HINT = 'bad_method';
        END IF;
        SELECT full_name INTO v_name FROM core.users WHERE id = p_user_id;
        v_exp := app._salary_expense(p.branch_id, app._branch_today(p.branch_id), v_amount, p_method,
            'Salary advance — ' || v_name || ' (' || app._month_label(p_period) || ')', 'ADV-' || to_char(p_period, 'YYYY-MM'), p_account_id);
    END IF;
    INSERT INTO core.pay_adjustments (tenant_id, branch_id, user_id, period, kind, amount, note, expense_id, idempotency_key, created_by)
    VALUES (core.ctx_tenant_id(), p.branch_id, p_user_id, p_period, p_kind, v_amount, nullif(btrim(p_note), ''), v_exp, p_key, core.ctx_user_id())
    RETURNING id INTO v_id;
    PERFORM core.audit('payroll.adjustment_added', 'user', p_user_id,
        jsonb_build_object('kind', p_kind, 'period', p_period, 'adjustmentId', v_id), p.branch_id);
    RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.pay_adjustment_void(p_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE a core.pay_adjustments; v_reason text := btrim(coalesce(p_reason, ''));
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    SELECT * INTO a FROM core.pay_adjustments WHERE id = p_id FOR UPDATE;
    IF a.id IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(a.branch_id);
    PERFORM app._assert_pay_target(a.user_id);
    IF length(v_reason) < 3 THEN RAISE EXCEPTION 'Give a short reason' USING ERRCODE = 'DC400', HINT = 'reason_required'; END IF;
    IF a.voided_at IS NOT NULL THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM core.pay_runs WHERE branch_id = a.branch_id AND period = a.period) THEN
        RAISE EXCEPTION 'This month''s payroll is approved. Reopen it to make changes.' USING ERRCODE = 'DC422', HINT = 'payroll_locked';
    END IF;
    UPDATE core.pay_adjustments SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = v_reason WHERE id = a.id;
    IF a.expense_id IS NOT NULL THEN   -- the advance's money: void that expense too
        UPDATE core.expense_payments SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = 'Advance voided: ' || v_reason
         WHERE expense_id = a.expense_id AND voided_at IS NULL;
        UPDATE core.expenses SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = 'Advance voided: ' || v_reason
         WHERE id = a.expense_id AND voided_at IS NULL;
    END IF;
    PERFORM core.audit('payroll.adjustment_voided', 'user', a.user_id,
        jsonb_build_object('kind', a.kind, 'period', a.period, 'adjustmentId', a.id, 'reason', v_reason), a.branch_id);
END $$;

-- ---------------------------------------------------------------- the pay sheet

-- A branch's payroll for a month: draft (live) or the approved / paid slips.
CREATE OR REPLACE FUNCTION app.payroll(p_branch_id uuid, p_period date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r core.pay_runs; v_rows jsonb;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    PERFORM core.assert_branch(p_branch_id);
    PERFORM app._check_period(p_period, p_branch_id);
    SELECT * INTO r FROM core.pay_runs WHERE branch_id = p_branch_id AND period = p_period;
    IF r.id IS NULL THEN
        SELECT coalesce(jsonb_agg(c || jsonb_build_object('name', u.full_name, 'roleName', ro.name) ORDER BY ro.rank, u.full_name), '[]')
          INTO v_rows
          FROM core.staff_pay sp JOIN core.users u ON u.id = sp.user_id JOIN core.roles ro ON ro.code = u.role_code
          CROSS JOIN LATERAL app._pay_calc(sp.user_id, p_period) c
         WHERE sp.branch_id = p_branch_id AND u.archived_at IS NULL;
    ELSE
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'slipId', s.id, 'userId', s.user_id, 'name', u.full_name, 'roleName', ro.name,
                    'payType', s.pay_type, 'rate', s.rate::text, 'days', s.days, 'hours', s.hours, 'overtimeHours', s.overtime_hours,
                    'basePay', s.base_pay::text, 'overtimePay', s.overtime_pay::text, 'commission', s.commission::text,
                    'ratingBonus', s.rating_bonus::text, 'bonuses', s.bonuses::text, 'deductions', s.deductions::text,
                    'advances', s.advances::text, 'gross', s.gross::text, 'net', s.net::text, 'carried', s.carried::text,
                    'paidLeaveDays', s.paid_leave_days, 'unpaidLeaveDays', s.unpaid_leave_days,
                    'leavePay', s.leave_pay::text, 'leaveDeduction', s.leave_deduction::text,
                    'detail', s.detail, 'expenseId', s.expense_id) ORDER BY ro.rank, u.full_name), '[]')
          INTO v_rows
          FROM core.pay_slips s JOIN core.users u ON u.id = s.user_id JOIN core.roles ro ON ro.code = u.role_code
         WHERE s.run_id = r.id;
    END IF;
    RETURN jsonb_build_object(
        'period', p_period, 'label', app._month_label(p_period),
        'status', CASE WHEN r.id IS NULL THEN 'draft' ELSE r.status END,
        'monthEnded', p_period < date_trunc('month', app._branch_today(p_branch_id))::date,
        'run', CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', r.id, 'version', r.version, 'approvedAt', r.approved_at, 'paidAt', r.paid_at, 'paidOn', r.paid_on, 'method', r.pay_method,
            'account', (SELECT name FROM core.money_accounts WHERE id = r.account_id),
            'approvedBy', (SELECT full_name FROM core.users WHERE id = r.approved_by),
            'paidBy', (SELECT full_name FROM core.users WHERE id = r.paid_by)) END,
        'people', v_rows,
        'totals', (SELECT jsonb_build_object(
            'people', count(*), 'gross', coalesce(sum((x->>'gross')::numeric), 0)::text,
            'deductions', coalesce(sum((x->>'deductions')::numeric + (x->>'leaveDeduction')::numeric), 0)::text,
            'advances', coalesce(sum((x->>'advances')::numeric), 0)::text,
            'net', coalesce(sum((x->>'net')::numeric), 0)::text,
            'hours', coalesce(sum((x->>'hours')::numeric), 0))
            FROM jsonb_array_elements(v_rows) x),
        -- People who work here but have no pay settings yet.
        'withoutPay', (SELECT count(*) FROM core.users u WHERE u.archived_at IS NULL AND u.status = 'active'
                        AND NOT EXISTS (SELECT 1 FROM core.staff_pay sp WHERE sp.user_id = u.id)
                        AND EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = p_branch_id)));
END $$;

-- Approve: freeze everyone's payslip for the month.
CREATE OR REPLACE FUNCTION app.payroll_approve(p_branch_id uuid, p_period date)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_run uuid; c jsonb; v_n int := 0;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    PERFORM core.assert_branch(p_branch_id);
    PERFORM app._check_period(p_period, p_branch_id);
    BEGIN
        INSERT INTO core.pay_runs (tenant_id, branch_id, period, approved_by)
        VALUES (core.ctx_tenant_id(), p_branch_id, p_period, core.ctx_user_id()) RETURNING id INTO v_run;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This month is already approved' USING ERRCODE = 'DC409', HINT = 'already_approved';
    END;
    FOR c IN SELECT app._pay_calc(sp.user_id, p_period) FROM core.staff_pay sp JOIN core.users u ON u.id = sp.user_id
              WHERE sp.branch_id = p_branch_id AND u.archived_at IS NULL LOOP
        INSERT INTO core.pay_slips (tenant_id, run_id, user_id, pay_type, rate, days, hours, overtime_hours, base_pay, overtime_pay,
                                    commission, rating_bonus, bonuses, deductions, advances, gross, net, carried, detail,
                                    paid_leave_days, unpaid_leave_days, leave_pay, leave_deduction)
        VALUES (core.ctx_tenant_id(), v_run, (c->>'userId')::uuid, c->>'payType', (c->>'rate')::numeric, (c->>'days')::int,
                (c->>'hours')::numeric, (c->>'overtimeHours')::numeric, (c->>'basePay')::numeric, (c->>'overtimePay')::numeric,
                (c->>'commission')::numeric, (c->>'ratingBonus')::numeric, (c->>'bonuses')::numeric, (c->>'deductions')::numeric,
                (c->>'advances')::numeric, (c->>'gross')::numeric, (c->>'net')::numeric, (c->>'carried')::numeric, c->'detail',
                (c->>'paidLeaveDays')::int, (c->>'unpaidLeaveDays')::int, (c->>'leavePay')::numeric, (c->>'leaveDeduction')::numeric);
        v_n := v_n + 1;
    END LOOP;
    IF v_n = 0 THEN
        RAISE EXCEPTION 'Nobody here has pay settings yet' USING ERRCODE = 'DC422', HINT = 'nobody_to_pay';
    END IF;
    PERFORM core.audit('payroll.approved', 'branch', p_branch_id, jsonb_build_object('period', p_period, 'people', v_n), p_branch_id);
    RETURN app.payroll(p_branch_id, p_period);
END $$;

-- Undo an approval (before paying) to change something.
CREATE OR REPLACE FUNCTION app.payroll_reopen(p_run_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r core.pay_runs;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    SELECT * INTO r FROM core.pay_runs WHERE id = p_run_id FOR UPDATE;
    IF r.id IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(r.branch_id);
    IF r.status = 'paid' THEN
        RAISE EXCEPTION 'This month is paid and cannot be reopened' USING ERRCODE = 'DC422', HINT = 'already_paid';
    END IF;
    IF length(btrim(coalesce(p_reason, ''))) < 3 THEN RAISE EXCEPTION 'Give a short reason' USING ERRCODE = 'DC400', HINT = 'reason_required'; END IF;
    DELETE FROM core.pay_runs WHERE id = r.id;
    PERFORM core.audit('payroll.reopened', 'branch', r.branch_id, jsonb_build_object('period', r.period, 'reason', btrim(p_reason)), r.branch_id);
END $$;

-- Pay: record each net amount as a Salaries expense, paid now.
DROP FUNCTION IF EXISTS app.payroll_pay(uuid, int, text, date);
CREATE OR REPLACE FUNCTION app.payroll_pay(p_run_id uuid, p_version int, p_method text, p_paid_on date, p_account_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r core.pay_runs; s record; v_day date; v_exp uuid; v_acc core.money_accounts;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    SELECT * INTO r FROM core.pay_runs WHERE id = p_run_id FOR UPDATE;
    IF r.id IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(r.branch_id);
    IF r.status = 'paid' THEN RETURN app.payroll(r.branch_id, r.period); END IF;
    IF r.version <> p_version THEN
        RAISE EXCEPTION 'This payroll was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    IF p_account_id IS NULL AND (p_method IS NULL OR p_method NOT IN ('cash', 'bank', 'card', 'wallet')) THEN
        RAISE EXCEPTION 'Choose how salaries were paid' USING ERRCODE = 'DC400', HINT = 'bad_method';
    END IF;
    v_acc := app._account_for(p_account_id, r.branch_id, p_method);
    v_day := coalesce(p_paid_on, app._branch_today(r.branch_id));
    PERFORM app._check_expense_day(v_day, r.branch_id);
    FOR s IN SELECT ps.id, ps.net, u.full_name FROM core.pay_slips ps JOIN core.users u ON u.id = ps.user_id
              WHERE ps.run_id = r.id AND ps.net > 0 LOOP
        v_exp := app._salary_expense(r.branch_id, v_day, s.net, v_acc.kind,
            'Salary ' || app._month_label(r.period) || ' — ' || s.full_name, 'PAY-' || to_char(r.period, 'YYYY-MM'), v_acc.id);
        UPDATE core.pay_slips SET expense_id = v_exp WHERE id = s.id;
    END LOOP;
    UPDATE core.pay_runs SET status = 'paid', paid_by = core.ctx_user_id(), paid_at = now(), pay_method = v_acc.kind, account_id = v_acc.id, paid_on = v_day
     WHERE id = r.id;
    PERFORM core.audit('payroll.paid', 'branch', r.branch_id,
        jsonb_build_object('period', r.period, 'method', v_acc.kind, 'account', v_acc.name,
                           'people', (SELECT count(*) FROM core.pay_slips WHERE run_id = r.id AND net > 0)), r.branch_id);
    RETURN app.payroll(r.branch_id, r.period);
END $$;

-- A payslip document (no checks: callers decide who may see it).
CREATE OR REPLACE FUNCTION app._payslip_doc(p_slip_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s core.pay_slips; r core.pay_runs;
BEGIN
    SELECT * INTO s FROM core.pay_slips WHERE id = p_slip_id;
    SELECT * INTO r FROM core.pay_runs WHERE id = s.run_id;
    RETURN jsonb_build_object(
        'paidLeaveDays', s.paid_leave_days, 'unpaidLeaveDays', s.unpaid_leave_days,
        'leavePay', s.leave_pay::text, 'leaveDeduction', s.leave_deduction::text,
        'restaurant', (SELECT name FROM core.tenants WHERE id = core.ctx_tenant_id()),
        'currency', (SELECT currency FROM core.tenants WHERE id = core.ctx_tenant_id()),
        'locale', (SELECT locale FROM core.tenants WHERE id = core.ctx_tenant_id()),
        'branch', (SELECT name FROM core.branches WHERE id = r.branch_id),
        'period', r.period, 'label', app._month_label(r.period), 'status', r.status, 'paidOn', r.paid_on, 'method', r.pay_method,
            'account', (SELECT name FROM core.money_accounts WHERE id = r.account_id),
        'name', (SELECT full_name FROM core.users WHERE id = s.user_id),
        'roleName', (SELECT ro.name FROM core.users u JOIN core.roles ro ON ro.code = u.role_code WHERE u.id = s.user_id),
        'payType', s.pay_type, 'rate', s.rate::text, 'days', s.days, 'hours', s.hours, 'overtimeHours', s.overtime_hours,
        'basePay', s.base_pay::text, 'overtimePay', s.overtime_pay::text, 'commission', s.commission::text,
        'ratingBonus', s.rating_bonus::text, 'bonuses', s.bonuses::text, 'deductions', s.deductions::text,
        'advances', s.advances::text, 'gross', s.gross::text, 'net', s.net::text, 'carried', s.carried::text, 'detail', s.detail);
END $$;
REVOKE EXECUTE ON FUNCTION app._payslip_doc(uuid) FROM dinecore_app;

-- One payslip, ready to print (payroll managers).
CREATE OR REPLACE FUNCTION app.payslip(p_slip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    SELECT r.branch_id INTO v_branch FROM core.pay_slips s JOIN core.pay_runs r ON r.id = s.run_id WHERE s.id = p_slip_id;
    IF v_branch IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_branch);
    RETURN app._payslip_doc(p_slip_id);
END $$;

-- The caller's own payslip (approved or paid months only).
CREATE OR REPLACE FUNCTION app.my_payslip(p_slip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant();
    IF NOT EXISTS (SELECT 1 FROM core.pay_slips WHERE id = p_slip_id AND user_id = core.ctx_user_id()) THEN
        RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404';
    END IF;
    RETURN app._payslip_doc(p_slip_id);
END $$;

COMMIT;
