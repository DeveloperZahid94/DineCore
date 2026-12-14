-- =============================================================================
-- app.* "My dashboard" (every staff member, their own numbers only) and
-- messages from owners / managers to staff.
--   anyone          their dashboard, their messages, "Got it"
--   staff.manage    send a message (everyone at a branch, or one person),
--                   see who read it, take it back
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Messages addressed to the caller (to them, or to everyone at a branch they work at).
CREATE OR REPLACE FUNCTION app._my_messages(p_limit int) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', m.id, 'body', m.body, 'at', m.created_at, 'toAll', m.to_user IS NULL,
               'from', (SELECT full_name FROM core.users WHERE id = m.from_user),
               'fromRole', (SELECT r.name FROM core.users u JOIN core.roles r ON r.code = u.role_code WHERE u.id = m.from_user),
               'branch', (SELECT name FROM core.branches WHERE id = m.branch_id),
               'read', EXISTS (SELECT 1 FROM core.staff_message_reads x WHERE x.message_id = m.id AND x.user_id = core.ctx_user_id()))
               ORDER BY m.created_at DESC), '[]')
      FROM (SELECT * FROM core.staff_messages m
             WHERE m.deleted_at IS NULL AND m.from_user <> core.ctx_user_id()
               AND (m.to_user = core.ctx_user_id()
                    OR (m.to_user IS NULL AND (core.has_permission('branch.all')
                        OR EXISTS (SELECT 1 FROM core.user_branch_assignments a
                                    WHERE a.user_id = core.ctx_user_id() AND a.branch_id = m.branch_id))))
               AND m.created_at >= (SELECT created_at FROM core.users WHERE id = core.ctx_user_id()) - interval '1 day'
             ORDER BY m.created_at DESC LIMIT p_limit) m
$$;
REVOKE EXECUTE ON FUNCTION app._my_messages(int) FROM dinecore_app;

-- Everything about the caller's own work: today, this month (with each
-- day), rewards, leave and messages. p_branch_id sets the local day.
CREATE OR REPLACE FUNCTION app.my_dashboard(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    me uuid := core.ctx_user_id(); v_tz text; v_today date; v_month date; v_year date; v_pay core.staff_pay; v_calc jsonb;
    v_earned numeric; v_taken numeric;
BEGIN
    PERFORM core.require_tenant();
    PERFORM core.assert_branch(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    v_today := (now() AT TIME ZONE v_tz)::date;
    v_month := date_trunc('month', v_today)::date;
    v_year := date_trunc('year', v_today)::date;
    SELECT * INTO v_pay FROM core.staff_pay WHERE user_id = me;
    IF v_pay.user_id IS NOT NULL THEN v_calc := app._pay_calc(me, v_month); END IF;

    -- Paid leave built up evenly over the year; paid + sick days taken this year.
    v_earned := round(coalesce(v_pay.paid_leave_per_year, 0) * ((v_today - v_year + 1)::numeric / ((v_year + interval '1 year')::date - v_year)), 1);
    SELECT coalesce(sum(least(l.end_date, v_today + 366) - greatest(l.start_date, v_year) + 1), 0) INTO v_taken
      FROM core.staff_leave l WHERE l.user_id = me AND l.status = 'approved' AND l.kind IN ('paid', 'sick')
       AND l.end_date >= v_year AND l.start_date < (v_year + interval '1 year')::date;

    RETURN (
        WITH days AS (SELECT d::date AS day FROM generate_series(v_month, v_today, interval '1 day') d),
        shifts AS (
            SELECT (sh.started_at AT TIME ZONE v_tz)::date AS day,
                   sum(extract(epoch FROM coalesce(sh.ended_at, now()) - sh.started_at)) / 3600 AS h
              FROM core.staff_shifts sh WHERE sh.user_id = me AND (sh.started_at AT TIME ZONE v_tz)::date >= v_month
             GROUP BY 1),
        sess AS (
            SELECT s.id, (s.opened_at AT TIME ZONE v_tz)::date AS day FROM core.table_sessions s
             WHERE s.waiter_id = me AND (s.opened_at AT TIME ZONE v_tz)::date >= v_month),
        ords AS (
            SELECT o.order_day AS day, o.id FROM core.orders o JOIN core.table_sessions s ON s.id = o.session_id
             WHERE s.waiter_id = me AND o.status <> 'cancelled' AND o.order_day >= v_month),
        sales AS (
            SELECT (b.paid_at AT TIME ZONE v_tz)::date AS day, b.total FROM core.bills b JOIN core.table_sessions s ON s.id = b.session_id
             WHERE s.waiter_id = me AND b.status = 'paid' AND (b.paid_at AT TIME ZONE v_tz)::date >= v_month),
        calls AS (
            SELECT (q.created_at AT TIME ZONE v_tz)::date AS day, extract(epoch FROM q.acknowledged_at - q.created_at) AS secs
              FROM core.service_requests q WHERE q.acknowledged_by = me AND (q.created_at AT TIME ZONE v_tz)::date >= v_month),
        revs AS (
            SELECT (r.created_at AT TIME ZONE v_tz)::date AS day, r.rating FROM core.reviews r JOIN core.table_sessions s ON s.id = r.session_id
             WHERE s.waiter_id = me AND (r.created_at AT TIME ZONE v_tz)::date >= v_month),
        daily AS (
            SELECT d.day,
                   round(coalesce((SELECT h FROM shifts WHERE shifts.day = d.day), 0), 2) AS hours,
                   (SELECT count(*) FROM sess WHERE sess.day = d.day) AS tables,
                   (SELECT count(*) FROM ords WHERE ords.day = d.day) AS orders,
                   (SELECT coalesce(sum(total), 0) FROM sales WHERE sales.day = d.day) AS sales,
                   (SELECT count(*) FROM calls WHERE calls.day = d.day) AS calls,
                   EXISTS (SELECT 1 FROM core.staff_leave l WHERE l.user_id = me AND l.status = 'approved'
                             AND d.day BETWEEN l.start_date AND l.end_date) AS on_leave
              FROM days d)
        SELECT jsonb_build_object(
            'name', (SELECT full_name FROM core.users WHERE id = me),
            'roleName', (SELECT r.name FROM core.users u JOIN core.roles r ON r.code = u.role_code WHERE u.id = me),
            'today', (SELECT jsonb_build_object(
                'date', v_today, 'onShift', (app._open_shift(me)).id IS NOT NULL, 'shiftStartedAt', (app._open_shift(me)).started_at,
                'hours', d.hours, 'tables', d.tables, 'orders', d.orders, 'sales', d.sales::text, 'calls', d.calls,
                'avgResponse', (SELECT round(avg(secs)) FROM calls WHERE calls.day = v_today),
                'rating', (SELECT round(avg(rating), 1) FROM revs WHERE revs.day = v_today),
                'reviews', (SELECT count(*) FROM revs WHERE revs.day = v_today),
                'openTables', (SELECT count(*) FROM core.table_sessions s WHERE s.waiter_id = me AND s.status <> 'closed'))
                FROM daily d WHERE d.day = v_today),
            'month', jsonb_build_object(
                'label', app._month_label(v_month),
                'hours', (SELECT coalesce(sum(hours), 0) FROM daily),
                'days', (SELECT count(*) FROM daily WHERE hours > 0),
                'tables', (SELECT count(*) FROM sess), 'orders', (SELECT count(*) FROM ords),
                'sales', (SELECT coalesce(sum(total), 0) FROM sales)::text,
                'calls', (SELECT count(*) FROM calls), 'avgResponse', (SELECT round(avg(secs)) FROM calls),
                'rating', (SELECT round(avg(rating), 1) FROM revs), 'reviews', (SELECT count(*) FROM revs),
                'fiveStar', (SELECT count(*) FROM revs WHERE rating = 5)),
            'daily', (SELECT coalesce(jsonb_agg(jsonb_build_object('day', day, 'hours', hours, 'tables', tables, 'orders', orders,
                                                                  'sales', sales::text, 'calls', calls, 'onLeave', on_leave) ORDER BY day), '[]')
                      FROM daily),
            'rewards', jsonb_build_object(
                'hasPay', v_pay.user_id IS NOT NULL,
                'bonuses', coalesce((SELECT jsonb_agg(jsonb_build_object('amount', a.amount::text, 'note', a.note, 'at', a.created_at,
                                          'by', (SELECT full_name FROM core.users WHERE id = a.created_by)) ORDER BY a.created_at DESC)
                                     FROM core.pay_adjustments a WHERE a.user_id = me AND a.kind = 'bonus' AND a.voided_at IS NULL
                                      AND a.period >= v_year), '[]'),
                'bonusMonth', coalesce(v_calc->>'bonuses', '0'),
                'commission', coalesce(v_calc->>'commission', '0'), 'commissionPct', coalesce(v_pay.commission_pct, 0)::text,
                'ratingBonus', coalesce(v_calc->>'ratingBonus', '0'), 'fiveStarBonus', coalesce(v_pay.five_star_bonus, 0)::text,
                'payType', v_pay.pay_type,
                'estimatedNet', v_calc->>'net'),
            'leave', jsonb_build_object(
                'perYear', coalesce(v_pay.paid_leave_per_year, 0), 'earned', v_earned, 'taken', v_taken,
                'remaining', greatest(v_earned - v_taken, 0),
                'unpaidTaken', (SELECT coalesce(sum(least(l.end_date, v_today + 366) - greatest(l.start_date, v_year) + 1), 0)
                                FROM core.staff_leave l WHERE l.user_id = me AND l.status = 'approved' AND l.kind = 'unpaid'
                                 AND l.end_date >= v_year),
                'pending', (SELECT count(*) FROM core.staff_leave l WHERE l.user_id = me AND l.status = 'pending'),
                'next', (SELECT jsonb_build_object('kind', l.kind, 'from', l.start_date, 'to', l.end_date)
                         FROM core.staff_leave l WHERE l.user_id = me AND l.status = 'approved' AND l.end_date >= v_today
                         ORDER BY l.start_date LIMIT 1)),
            'messages', app._my_messages(30))
    );
END $$;

-- "Got it": the caller has read these messages.
CREATE OR REPLACE FUNCTION app.my_messages_read(p_ids uuid[])
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant();
    INSERT INTO core.staff_message_reads (message_id, tenant_id, user_id)
    SELECT (m->>'id')::uuid, core.ctx_tenant_id(), core.ctx_user_id()
      FROM jsonb_array_elements(app._my_messages(200)) m
     WHERE (m->>'id')::uuid = ANY (p_ids)
    ON CONFLICT DO NOTHING;
END $$;

-- Owners / managers: send a message to everyone at a branch, or one person.
CREATE OR REPLACE FUNCTION app.staff_message_send(p_branch_id uuid, p_to_user uuid, p_body text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid; v_body text := btrim(coalesce(p_body, ''));
BEGIN
    PERFORM core.assert_permission('staff.manage');
    PERFORM core.assert_branch(p_branch_id);
    IF length(v_body) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'Write a message (up to 1,000 characters)' USING ERRCODE = 'DC400', HINT = 'bad_body';
    END IF;
    IF p_to_user IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM core.users u WHERE u.id = p_to_user AND u.archived_at IS NULL
           AND (u.role_code IN ('owner', 'admin')
                OR EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = p_branch_id))) THEN
        RAISE EXCEPTION 'Staff member not found' USING ERRCODE = 'DC404';
    END IF;
    INSERT INTO core.staff_messages (tenant_id, branch_id, from_user, to_user, body)
    VALUES (core.ctx_tenant_id(), p_branch_id, core.ctx_user_id(), p_to_user, v_body) RETURNING id INTO v_id;
    PERFORM core.audit('staff.message_sent', 'staff_message', v_id, jsonb_build_object('to', p_to_user), p_branch_id);
    PERFORM core.emit('staff.message', p_branch_id, NULL, jsonb_build_object('messageId', v_id, 'to', p_to_user, 'fromId', core.ctx_user_id(),
        'from', (SELECT full_name FROM core.users WHERE id = core.ctx_user_id())));
    RETURN v_id;
END $$;

-- Messages sent at a branch, with who has read them.
CREATE OR REPLACE FUNCTION app.staff_messages_sent(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('staff.manage');
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce((SELECT jsonb_agg(x ORDER BY x->>'at' DESC) FROM (
        SELECT jsonb_build_object(
            'id', m.id, 'body', m.body, 'at', m.created_at, 'from', fu.full_name, 'mine', m.from_user = core.ctx_user_id(),
            'to', (SELECT full_name FROM core.users WHERE id = m.to_user), 'toAll', m.to_user IS NULL,
            'readBy', coalesce((SELECT jsonb_agg(u.full_name ORDER BY r.read_at) FROM core.staff_message_reads r
                                JOIN core.users u ON u.id = r.user_id WHERE r.message_id = m.id), '[]'),
            'audience', CASE WHEN m.to_user IS NOT NULL THEN 1 ELSE
                (SELECT count(*) FROM core.users u WHERE u.archived_at IS NULL AND u.status = 'active' AND u.id <> m.from_user
                   AND EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = m.branch_id)) END) AS x
          FROM core.staff_messages m JOIN core.users fu ON fu.id = m.from_user
         WHERE m.branch_id = p_branch_id AND m.deleted_at IS NULL
         ORDER BY m.created_at DESC LIMIT 50) q), '[]');
END $$;

-- Take a message back (the sender, or an owner / admin).
CREATE OR REPLACE FUNCTION app.staff_message_delete(p_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE m core.staff_messages;
BEGIN
    PERFORM core.assert_permission('staff.manage');
    SELECT * INTO m FROM core.staff_messages WHERE id = p_id AND deleted_at IS NULL;
    IF m.id IS NULL THEN RAISE EXCEPTION 'Not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(m.branch_id);
    IF m.from_user <> core.ctx_user_id() AND (SELECT role_code FROM core.users WHERE id = core.ctx_user_id()) NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'Only the sender can take this message back' USING ERRCODE = 'DC403', HINT = 'not_sender';
    END IF;
    UPDATE core.staff_messages SET deleted_at = now() WHERE id = m.id;
    PERFORM core.audit('staff.message_deleted', 'staff_message', m.id, '{}'::jsonb, m.branch_id);
END $$;

COMMIT;
