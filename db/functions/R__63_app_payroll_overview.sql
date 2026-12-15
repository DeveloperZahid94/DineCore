-- =============================================================================
-- app.payroll_overview: the payroll home page for a branch and a year.
--   * month by month: status (draft / approved / paid), people, gross, net,
--     deductions, advances, and the cost split (basic, extras)
--   * to-do: leave waiting for a decision, people with no pay set, ended months
--     not approved yet, approved months not paid yet
--   * who is on the payroll (monthly / daily / hourly)
-- Months without an approved run are worked out live, as on the pay sheet.
--   payroll.manage   required. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app.payroll_overview(p_branch_id uuid, p_year int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_today date; v_cur date; v_first date; v_last date; v_months jsonb := '[]'; m date; r core.pay_runs; v_rows jsonb;
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    PERFORM core.assert_branch(p_branch_id);
    v_today := app._branch_today(p_branch_id);
    v_cur := date_trunc('month', v_today)::date;
    IF p_year IS NULL OR p_year < extract(year FROM v_cur)::int - 3 OR p_year > extract(year FROM v_cur)::int THEN
        RAISE EXCEPTION 'Choose a year that has started' USING ERRCODE = 'DC400', HINT = 'bad_period';
    END IF;
    SELECT greatest(make_date(p_year, 1, 1), date_trunc('month', b.created_at AT TIME ZONE b.timezone)::date,
                    (v_cur - interval '3 years')::date)
      INTO v_first FROM core.branches b WHERE b.id = p_branch_id;
    v_last := least(make_date(p_year, 12, 1), v_cur);

    m := v_first;
    WHILE m <= v_last LOOP
        SELECT * INTO r FROM core.pay_runs WHERE branch_id = p_branch_id AND period = m;
        IF r.id IS NOT NULL THEN
            SELECT coalesce(jsonb_agg(jsonb_build_object(
                       'gross', s.gross, 'net', s.net, 'deductions', s.deductions + s.leave_deduction, 'advances', s.advances,
                       'basic', s.base_pay + s.overtime_pay,
                       'extras', s.commission + s.rating_bonus + s.bonuses + s.leave_pay)), '[]')
              INTO v_rows FROM core.pay_slips s WHERE s.run_id = r.id;
        ELSE
            SELECT coalesce(jsonb_agg(jsonb_build_object(
                       'gross', (c->>'gross')::numeric, 'net', (c->>'net')::numeric,
                       'deductions', (c->>'deductions')::numeric + (c->>'leaveDeduction')::numeric,
                       'advances', (c->>'advances')::numeric,
                       'basic', (c->>'basePay')::numeric + (c->>'overtimePay')::numeric,
                       'extras', (c->>'commission')::numeric + (c->>'ratingBonus')::numeric + (c->>'bonuses')::numeric
                                 + (c->>'leavePay')::numeric)), '[]')
              INTO v_rows
              FROM core.staff_pay sp JOIN core.users u ON u.id = sp.user_id
              CROSS JOIN LATERAL app._pay_calc(sp.user_id, m) c
             WHERE sp.branch_id = p_branch_id AND u.archived_at IS NULL;
        END IF;
        v_months := v_months || jsonb_build_object(
            'period', m, 'label', app._month_label(m),
            'status', CASE WHEN r.id IS NULL THEN 'draft' ELSE r.status END,
            'runId', r.id, 'paidOn', r.paid_on, 'current', m = v_cur, 'ended', m < v_cur,
            'people', jsonb_array_length(v_rows),
            'gross', (SELECT coalesce(sum((x->>'gross')::numeric), 0)::text FROM jsonb_array_elements(v_rows) x),
            'net', (SELECT coalesce(sum((x->>'net')::numeric), 0)::text FROM jsonb_array_elements(v_rows) x),
            'deductions', (SELECT coalesce(sum((x->>'deductions')::numeric), 0)::text FROM jsonb_array_elements(v_rows) x),
            'advances', (SELECT coalesce(sum((x->>'advances')::numeric), 0)::text FROM jsonb_array_elements(v_rows) x),
            'basic', (SELECT coalesce(sum((x->>'basic')::numeric), 0)::text FROM jsonb_array_elements(v_rows) x),
            'extras', (SELECT coalesce(sum((x->>'extras')::numeric), 0)::text FROM jsonb_array_elements(v_rows) x));
        m := (m + interval '1 month')::date;
    END LOOP;

    RETURN jsonb_build_object(
        'year', p_year, 'today', v_today, 'currentPeriod', v_cur,
        'months', v_months,
        'staff', (SELECT jsonb_build_object(
                    'active', count(*),
                    'onPayroll', count(*) FILTER (WHERE sp.user_id IS NOT NULL AND sp.branch_id = p_branch_id),
                    'withoutPay', count(*) FILTER (WHERE sp.user_id IS NULL),
                    'monthly', count(*) FILTER (WHERE sp.branch_id = p_branch_id AND sp.pay_type = 'monthly'),
                    'daily', count(*) FILTER (WHERE sp.branch_id = p_branch_id AND sp.pay_type = 'daily'),
                    'hourly', count(*) FILTER (WHERE sp.branch_id = p_branch_id AND sp.pay_type = 'hourly'))
                  FROM core.users u LEFT JOIN core.staff_pay sp ON sp.user_id = u.id
                 WHERE u.archived_at IS NULL AND u.status = 'active'
                   AND EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = p_branch_id)),
        'todo', jsonb_build_object(
            'pendingLeave', (SELECT count(*) FROM core.staff_leave l WHERE l.branch_id = p_branch_id AND l.status = 'pending'),
            -- The last three ended months that have people on pay but no approved run.
            'toApprove', coalesce((SELECT jsonb_agg(jsonb_build_object('period', p, 'label', app._month_label(p)) ORDER BY p)
                FROM (SELECT (v_cur - (g || ' month')::interval)::date AS p FROM generate_series(1, 3) g) mm
               WHERE NOT EXISTS (SELECT 1 FROM core.pay_runs pr WHERE pr.branch_id = p_branch_id AND pr.period = mm.p)
                 AND EXISTS (SELECT 1 FROM core.staff_pay sp WHERE sp.branch_id = p_branch_id)
                 AND mm.p >= (SELECT date_trunc('month', b.created_at AT TIME ZONE b.timezone)::date FROM core.branches b WHERE b.id = p_branch_id)), '[]'),
            'toPay', coalesce((SELECT jsonb_agg(jsonb_build_object('runId', pr.id, 'period', pr.period, 'label', app._month_label(pr.period),
                    'net', (SELECT coalesce(sum(s.net), 0)::text FROM core.pay_slips s WHERE s.run_id = pr.id)) ORDER BY pr.period)
                FROM core.pay_runs pr WHERE pr.branch_id = p_branch_id AND pr.status = 'approved'), '[]')));
END $$;

COMMIT;
