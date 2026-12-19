-- =============================================================================
-- app.* leave and "My pay".
--   any staff member   ask for leave, cancel a pending request, see their own
--                      leave, hours and payslips
--   staff.manage       approve / reject requests, add leave for someone
-- Approved leave feeds payroll (see app._pay_calc). Months already approved
-- in payroll cannot change. Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app._leave_doc(l core.staff_leave) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', l.id, 'userId', l.user_id, 'name', (SELECT full_name FROM core.users WHERE id = l.user_id),
        'kind', l.kind, 'from', l.start_date, 'to', l.end_date, 'days', l.end_date - l.start_date + 1,
        'note', l.note, 'status', l.status, 'createdAt', l.created_at, 'version', l.version,
        'decidedBy', (SELECT full_name FROM core.users WHERE id = l.decided_by), 'decidedAt', l.decided_at,
        'decisionNote', l.decision_note, 'mine', l.user_id = core.ctx_user_id())
$$;
REVOKE EXECUTE ON FUNCTION app._leave_doc(core.staff_leave) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._check_leave(p_user_id uuid, p_branch_id uuid, p_kind text, p_from date, p_to date, p_except uuid)
RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('paid', 'unpaid', 'sick') THEN
        RAISE EXCEPTION 'Choose paid, unpaid or sick leave' USING ERRCODE = 'DC400', HINT = 'bad_kind';
    END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 90
       OR p_from > app._branch_today(p_branch_id) + 365 OR p_from < app._branch_today(p_branch_id) - 120 THEN
        RAISE EXCEPTION 'Choose dates within a year, up to 91 days long' USING ERRCODE = 'DC400', HINT = 'bad_dates';
    END IF;
    IF EXISTS (SELECT 1 FROM core.staff_leave l WHERE l.user_id = p_user_id AND l.status IN ('pending', 'approved')
                 AND l.id IS DISTINCT FROM p_except AND l.start_date <= p_to AND l.end_date >= p_from) THEN
        RAISE EXCEPTION 'There is already leave on some of these days' USING ERRCODE = 'DC409', HINT = 'overlap';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._check_leave(uuid, uuid, text, date, date, uuid) FROM dinecore_app;

-- Payroll for any month these days touch is already approved?
CREATE OR REPLACE FUNCTION app._leave_locked(p_user_id uuid, p_from date, p_to date) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM core.pay_runs r JOIN core.staff_pay sp ON sp.branch_id = r.branch_id AND sp.user_id = p_user_id
                WHERE r.period BETWEEN date_trunc('month', p_from)::date AND date_trunc('month', p_to)::date) THEN
        RAISE EXCEPTION 'Payroll for that month is already approved. Reopen it first.' USING ERRCODE = 'DC422', HINT = 'payroll_locked';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._leave_locked(uuid, date, date) FROM dinecore_app;

-- ---------------------------------------------------------------- staff (self)

CREATE OR REPLACE FUNCTION app.leave_request(p_branch_id uuid, p_kind text, p_from date, p_to date, p_note text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE l core.staff_leave;
BEGIN
    PERFORM core.assert_module('payroll');
    PERFORM core.require_tenant();
    PERFORM core.assert_branch(p_branch_id);
    PERFORM app._check_leave(core.ctx_user_id(), p_branch_id, p_kind, p_from, p_to, NULL);
    INSERT INTO core.staff_leave (tenant_id, branch_id, user_id, kind, start_date, end_date, note, created_by)
    VALUES (core.ctx_tenant_id(), p_branch_id, core.ctx_user_id(), p_kind, p_from, p_to, left(nullif(btrim(p_note), ''), 200), core.ctx_user_id())
    RETURNING * INTO l;
    PERFORM core.audit('leave.requested', 'leave', l.id, jsonb_build_object('kind', p_kind, 'from', p_from, 'to', p_to), p_branch_id);
    PERFORM core.emit('leave.requested', p_branch_id, NULL, jsonb_build_object('leaveId', l.id,
        'name', (SELECT full_name FROM core.users WHERE id = l.user_id), 'days', p_to - p_from + 1));
    RETURN app._leave_doc(l);
END $$;

CREATE OR REPLACE FUNCTION app.leave_cancel(p_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE l core.staff_leave;
BEGIN
    PERFORM core.assert_module('payroll');
    PERFORM core.require_tenant();
    SELECT * INTO l FROM core.staff_leave WHERE id = p_id AND user_id = core.ctx_user_id() FOR UPDATE;
    IF l.id IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    IF l.status <> 'pending' THEN
        RAISE EXCEPTION 'Only a request that is still waiting can be cancelled. Ask your manager.' USING ERRCODE = 'DC422', HINT = 'not_pending';
    END IF;
    UPDATE core.staff_leave SET status = 'cancelled' WHERE id = l.id;
    PERFORM core.audit('leave.cancelled', 'leave', l.id, '{}'::jsonb, l.branch_id);
END $$;

-- Everything a staff member sees about themselves: this month so far, leave,
-- and payslips of approved / paid months.
CREATE OR REPLACE FUNCTION app.my_pay()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branch uuid; v_tz text; v_period date; v_from timestamptz;
BEGIN
    PERFORM core.assert_module('payroll');
    PERFORM core.require_tenant();
    v_branch := coalesce((SELECT branch_id FROM core.staff_pay WHERE user_id = core.ctx_user_id()),
                         (SELECT branch_id FROM core.user_branch_assignments WHERE user_id = core.ctx_user_id() LIMIT 1));
    v_tz := coalesce((SELECT timezone FROM core.branches WHERE id = v_branch), 'UTC');
    v_period := date_trunc('month', (now() AT TIME ZONE v_tz)::date)::date;
    v_from := v_period::timestamp AT TIME ZONE v_tz;     -- sargable month start (db/README.md)
    RETURN jsonb_build_object(
        'name', (SELECT full_name FROM core.users WHERE id = core.ctx_user_id()),
        'month', jsonb_build_object(
            'label', app._month_label(v_period),
            'shifts', (SELECT count(*) FROM core.staff_shifts sh WHERE sh.user_id = core.ctx_user_id()
                        AND sh.started_at >= v_from),
            'days', (SELECT count(DISTINCT (sh.started_at AT TIME ZONE v_tz)::date) FROM core.staff_shifts sh
                      WHERE sh.user_id = core.ctx_user_id() AND sh.started_at >= v_from),
            'hours', round(coalesce((SELECT sum(extract(epoch FROM coalesce(sh.ended_at, now()) - sh.started_at)) FROM core.staff_shifts sh
                      WHERE sh.user_id = core.ctx_user_id() AND sh.started_at >= v_from), 0) / 3600, 2),
            'leaveDays', (SELECT coalesce(sum(least(l.end_date, (v_period + interval '1 month')::date - 1) - greatest(l.start_date, v_period) + 1), 0)
                           FROM core.staff_leave l WHERE l.user_id = core.ctx_user_id() AND l.status = 'approved'
                            AND l.start_date < (v_period + interval '1 month')::date AND l.end_date >= v_period)),
        'payType', (SELECT pay_type FROM core.staff_pay WHERE user_id = core.ctx_user_id()),
        'leave', coalesce((SELECT jsonb_agg(app._leave_doc(l) ORDER BY l.start_date DESC)
                           FROM (SELECT * FROM core.staff_leave WHERE user_id = core.ctx_user_id()
                                 ORDER BY start_date DESC LIMIT 40) l), '[]'),
        'payslips', coalesce((SELECT jsonb_agg(jsonb_build_object('slipId', s.id, 'period', r.period, 'label', app._month_label(r.period),
                                  'status', r.status, 'net', s.net::text, 'paidOn', r.paid_on) ORDER BY r.period DESC)
                              FROM core.pay_slips s JOIN core.pay_runs r ON r.id = s.run_id
                              WHERE s.user_id = core.ctx_user_id()), '[]'));
END $$;

-- ---------------------------------------------------------------- managers

-- Leave for a branch: requests waiting first, then the latest decisions.
CREATE OR REPLACE FUNCTION app.leave_list(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_module('payroll');
    PERFORM core.assert_permission('staff.manage');
    PERFORM core.assert_branch(p_branch_id);
    RETURN jsonb_build_object(
        'pending', coalesce((SELECT jsonb_agg(app._leave_doc(l) ORDER BY l.start_date)
                             FROM core.staff_leave l WHERE l.branch_id = p_branch_id AND l.status = 'pending'), '[]'),
        'upcoming', coalesce((SELECT jsonb_agg(app._leave_doc(l) ORDER BY l.start_date)
                              FROM core.staff_leave l WHERE l.branch_id = p_branch_id AND l.status = 'approved'
                               AND l.end_date >= app._branch_today(p_branch_id)), '[]'),
        'recent', coalesce((SELECT jsonb_agg(app._leave_doc(l) ORDER BY l.decided_at DESC)
                            FROM (SELECT * FROM core.staff_leave WHERE branch_id = p_branch_id
                                    AND status IN ('approved', 'rejected') AND end_date < app._branch_today(p_branch_id)
                                  ORDER BY decided_at DESC NULLS LAST LIMIT 30) l), '[]'));
END $$;

CREATE OR REPLACE FUNCTION app.leave_decide(p_id uuid, p_version int, p_approve boolean, p_note text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE l core.staff_leave;
BEGIN
    PERFORM core.assert_module('payroll');
    PERFORM core.assert_permission('staff.manage');
    SELECT * INTO l FROM core.staff_leave WHERE id = p_id FOR UPDATE;
    IF l.id IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(l.branch_id);
    IF l.user_id = core.ctx_user_id() AND (SELECT role_code FROM core.users WHERE id = core.ctx_user_id()) <> 'owner' THEN
        RAISE EXCEPTION 'You cannot approve your own leave' USING ERRCODE = 'DC403', HINT = 'own_leave';
    END IF;
    IF l.user_id <> core.ctx_user_id() THEN PERFORM app._assert_can_manage_user(l.user_id); END IF;
    IF l.status <> 'pending' OR l.version <> p_version THEN
        RAISE EXCEPTION 'This request was already handled. Reload.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    IF p_approve THEN PERFORM app._leave_locked(l.user_id, l.start_date, l.end_date); END IF;
    UPDATE core.staff_leave SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
           decided_by = core.ctx_user_id(), decided_at = now(), decision_note = left(nullif(btrim(p_note), ''), 200)
     WHERE id = l.id RETURNING * INTO l;
    PERFORM core.audit(CASE WHEN p_approve THEN 'leave.approved' ELSE 'leave.rejected' END, 'leave', l.id,
        jsonb_build_object('userId', l.user_id, 'kind', l.kind, 'from', l.start_date, 'to', l.end_date), l.branch_id);
    RETURN app._leave_doc(l);
END $$;

-- A manager records leave for someone (approved straight away), e.g. sick days.
CREATE OR REPLACE FUNCTION app.leave_add_for(p_user_id uuid, p_branch_id uuid, p_kind text, p_from date, p_to date, p_note text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE l core.staff_leave;
BEGIN
    PERFORM core.assert_module('payroll');
    PERFORM core.assert_permission('staff.manage');
    PERFORM core.assert_branch(p_branch_id);
    IF p_user_id = core.ctx_user_id() AND (SELECT role_code FROM core.users WHERE id = core.ctx_user_id()) <> 'owner' THEN
        RAISE EXCEPTION 'You cannot approve your own leave' USING ERRCODE = 'DC403', HINT = 'own_leave';
    END IF;
    IF p_user_id <> core.ctx_user_id() THEN PERFORM app._assert_can_manage_user(p_user_id); END IF;
    PERFORM app._check_leave(p_user_id, p_branch_id, p_kind, p_from, p_to, NULL);
    PERFORM app._leave_locked(p_user_id, p_from, p_to);
    INSERT INTO core.staff_leave (tenant_id, branch_id, user_id, kind, start_date, end_date, note, status, created_by, decided_by, decided_at)
    VALUES (core.ctx_tenant_id(), p_branch_id, p_user_id, p_kind, p_from, p_to, left(nullif(btrim(p_note), ''), 200), 'approved',
            core.ctx_user_id(), core.ctx_user_id(), now())
    RETURNING * INTO l;
    PERFORM core.audit('leave.added', 'leave', l.id, jsonb_build_object('userId', p_user_id, 'kind', p_kind, 'from', p_from, 'to', p_to), p_branch_id);
    RETURN app._leave_doc(l);
END $$;

COMMIT;
