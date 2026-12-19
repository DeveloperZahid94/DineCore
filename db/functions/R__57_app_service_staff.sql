-- =============================================================================
-- app.* service staff: shifts (clock in/out), who serves which table (auto or
-- manual), the service board for the Floor screen, attendance and the staff
-- performance report.
--   any staff member      start / end their own shift
--   service.operate       take a table themselves
--   service.assign        assign tables to others, change the mode, start or
--                         end someone else's shift
--   staff.manage          set how many tables someone serves at once
--   report.read           staff performance
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Waiters see only their own tables (plus free tables and tables nobody has
-- yet). Anyone who assigns tables or handles bills sees the whole floor.
CREATE OR REPLACE FUNCTION app._own_tables_only() RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT core.has_permission('service.operate') AND NOT core.has_permission('service.assign')
       AND NOT core.has_permission('bill.manage')
$$;
REVOKE EXECUTE ON FUNCTION app._own_tables_only() FROM dinecore_app;

-- May the caller see this table session (and its orders, calls, bill)?
CREATE OR REPLACE FUNCTION app._sees_session(p_session_id uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT NOT app._own_tables_only() OR p_session_id IS NULL
        OR EXISTS (SELECT 1 FROM core.table_sessions s
                    WHERE s.id = p_session_id AND (s.waiter_id IS NULL OR s.waiter_id = core.ctx_user_id()))
$$;
REVOKE EXECUTE ON FUNCTION app._sees_session(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._assert_sees_session(p_session_id uuid) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT app._sees_session(p_session_id) THEN
        RAISE EXCEPTION 'This table is served by another waiter' USING ERRCODE = 'DC403', HINT = 'not_your_table';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._assert_sees_session(uuid) FROM dinecore_app;

-- First name for guests ("Ali is on the way"), never the full name.
CREATE OR REPLACE FUNCTION app._first_name(p_full text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(split_part(btrim(coalesce(p_full, '')), ' ', 1), '') $$;
REVOKE EXECUTE ON FUNCTION app._first_name(text) FROM dinecore_app;

-- The caller's (or someone's) open shift.
CREATE OR REPLACE FUNCTION app._open_shift(p_user_id uuid) RETURNS core.staff_shifts
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT * FROM core.staff_shifts WHERE user_id = p_user_id AND ended_at IS NULL $$;
REVOKE EXECUTE ON FUNCTION app._open_shift(uuid) FROM dinecore_app;

-- Start a shift (for oneself, or for someone else with service.assign).
CREATE OR REPLACE FUNCTION app._shift_start(p_user_id uuid, p_branch_id uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid; v_open core.staff_shifts;
BEGIN
    PERFORM core.assert_branch(p_branch_id);
    IF NOT EXISTS (SELECT 1 FROM core.users u WHERE u.id = p_user_id AND u.status = 'active' AND u.archived_at IS NULL
                     AND (u.role_code IN ('owner', 'admin')
                          OR EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = p_branch_id)
                          OR EXISTS (SELECT 1 FROM core.role_permissions rp WHERE rp.role_code = u.role_code AND rp.permission_code = 'branch.all'))) THEN
        RAISE EXCEPTION 'This person does not work at this branch' USING ERRCODE = 'DC404', HINT = 'user_not_in_branch';
    END IF;
    v_open := app._open_shift(p_user_id);
    IF v_open.id IS NOT NULL THEN
        IF v_open.branch_id = p_branch_id THEN RETURN v_open.id; END IF;
        RAISE EXCEPTION 'Already on shift at another branch. End that shift first.' USING ERRCODE = 'DC409', HINT = 'shift_elsewhere';
    END IF;
    INSERT INTO core.staff_shifts (tenant_id, branch_id, user_id, started_by)
    VALUES (core.ctx_tenant_id(), p_branch_id, p_user_id, core.ctx_user_id()) RETURNING id INTO v_id;
    PERFORM core.audit('shift.started', 'user', p_user_id, jsonb_build_object('shiftId', v_id), p_branch_id);
    PERFORM core.emit('staff.shift', p_branch_id, NULL, jsonb_build_object('userId', p_user_id, 'onShift', true));
    PERFORM core.assign_fill(p_branch_id);
    RETURN v_id;
END $$;
REVOKE EXECUTE ON FUNCTION app._shift_start(uuid, uuid) FROM dinecore_app;

-- End a shift: their open tables go back to the pool (and on to others in auto mode).
CREATE OR REPLACE FUNCTION app._shift_end(p_user_id uuid, p_note text) RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_open core.staff_shifts; v_n int;
BEGIN
    v_open := app._open_shift(p_user_id);
    IF v_open.id IS NULL THEN RETURN; END IF;
    PERFORM core.assert_branch(v_open.branch_id);
    UPDATE core.staff_shifts SET ended_at = now(), ended_by = core.ctx_user_id(), end_note = left(nullif(btrim(p_note), ''), 200)
     WHERE id = v_open.id;
    UPDATE core.table_sessions SET waiter_id = NULL, assigned_at = NULL WHERE waiter_id = p_user_id AND status <> 'closed';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    UPDATE core.service_requests SET assigned_to = NULL WHERE assigned_to = p_user_id AND status <> 'resolved';
    PERFORM core.audit('shift.ended', 'user', p_user_id,
        jsonb_build_object('shiftId', v_open.id, 'tablesHandedBack', v_n, 'minutes',
                           round(extract(epoch FROM now() - v_open.started_at) / 60)), v_open.branch_id);
    PERFORM core.emit('staff.shift', v_open.branch_id, NULL, jsonb_build_object('userId', p_user_id, 'onShift', false));
    PERFORM core.assign_fill(v_open.branch_id);
END $$;
REVOKE EXECUTE ON FUNCTION app._shift_end(uuid, text) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.shift_start(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant();
    PERFORM app._shift_start(core.ctx_user_id(), p_branch_id);
    RETURN app.my_shift();
END $$;

CREATE OR REPLACE FUNCTION app.shift_end(p_note text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant();
    PERFORM app._shift_end(core.ctx_user_id(), p_note);
    RETURN app.my_shift();
END $$;

-- Managers: start or end someone else's shift (forgot to clock in/out).
CREATE OR REPLACE FUNCTION app.shift_start_for(p_user_id uuid, p_branch_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('service.assign');
    PERFORM app._shift_start(p_user_id, p_branch_id);
END $$;

CREATE OR REPLACE FUNCTION app.shift_end_for(p_user_id uuid, p_note text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('service.assign');
    IF (app._open_shift(p_user_id)).id IS NULL THEN
        RAISE EXCEPTION 'Not on shift' USING ERRCODE = 'DC404', HINT = 'not_on_shift';
    END IF;
    PERFORM app._shift_end(p_user_id, p_note);
END $$;

-- The caller's shift and tables (for the shift button in the staff app).
CREATE OR REPLACE FUNCTION app.my_shift()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.staff_shifts; u core.users;
BEGIN
    PERFORM core.require_tenant();
    v := app._open_shift(core.ctx_user_id());
    SELECT * INTO u FROM core.users WHERE id = core.ctx_user_id();
    RETURN jsonb_build_object(
        'onShift', v.id IS NOT NULL, 'shiftId', v.id, 'branchId', v.branch_id, 'startedAt', v.started_at,
        'branchName', (SELECT name FROM core.branches WHERE id = v.branch_id),
        'capacity', core.waiter_capacity(u.role_code, u.max_tables),
        'tables', coalesce((SELECT jsonb_agg(jsonb_build_object('sessionId', s.id, 'tableLabel', t.label, 'assignedAt', s.assigned_at)
                                             ORDER BY t.label)
                            FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
                            WHERE s.waiter_id = core.ctx_user_id() AND s.status <> 'closed'), '[]'));
END $$;

-- Floor screen: mode, who is on shift with their load, and tables with nobody.
CREATE OR REPLACE FUNCTION app.service_board(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b core.branches; v_own boolean := app._own_tables_only(); v_me uuid := core.ctx_user_id();
BEGIN
    PERFORM core.assert_permission('table.read');
    PERFORM core.assert_branch(p_branch_id);
    SELECT * INTO b FROM core.branches WHERE id = p_branch_id;
    RETURN jsonb_build_object(
        'mode', b.assign_mode, 'escalateSeconds', b.call_escalate_seconds,
        'canAssign', core.has_permission('service.assign'),
        'canTake', core.has_permission('service.operate'),
        'me', app.my_shift(),
        'staff', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'userId', u.id, 'name', u.full_name, 'role', u.role_code, 'roleName', r.name,
                    'startedAt', sh.started_at, 'capacity', core.waiter_capacity(u.role_code, u.max_tables),
                    'tables', coalesce((SELECT jsonb_agg(jsonb_build_object('sessionId', s.id, 'label', t.label) ORDER BY t.label)
                                        FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
                                        WHERE s.waiter_id = u.id AND s.status <> 'closed'), '[]'),
                    'openCalls', (SELECT count(*) FROM core.service_requests q WHERE q.assigned_to = u.id AND q.status = 'open'))
                    ORDER BY core.waiter_capacity(u.role_code, u.max_tables) = 0, u.full_name)
                  FROM core.staff_shifts sh JOIN core.users u ON u.id = sh.user_id JOIN core.roles r ON r.code = u.role_code
                  WHERE sh.branch_id = p_branch_id AND sh.ended_at IS NULL
                    AND (NOT v_own OR u.id = v_me)), '[]'),
        'unassigned', coalesce((SELECT jsonb_agg(jsonb_build_object('sessionId', s.id, 'label', t.label, 'openedAt', s.opened_at)
                                                 ORDER BY s.opened_at)
                                FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
                                WHERE s.branch_id = p_branch_id AND s.status <> 'closed' AND s.waiter_id IS NULL), '[]'),
        -- Everyone who could be given a table: waiters of this branch (on shift
        -- or not; giving them a table starts their shift) and anyone on shift.
        'assignable', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'userId', u.id, 'name', u.full_name, 'roleName', r.name,
                    'onShift', sh.id IS NOT NULL, 'capacity', core.waiter_capacity(u.role_code, u.max_tables),
                    'load', (SELECT count(*) FROM core.table_sessions s WHERE s.waiter_id = u.id AND s.status <> 'closed'))
                    ORDER BY sh.id IS NULL, core.waiter_capacity(u.role_code, u.max_tables) = 0, u.full_name)
                  FROM core.users u JOIN core.roles r ON r.code = u.role_code
                  LEFT JOIN core.staff_shifts sh ON sh.user_id = u.id AND sh.ended_at IS NULL AND sh.branch_id = p_branch_id
                  WHERE u.status = 'active' AND u.archived_at IS NULL
                    AND (NOT v_own OR u.id = v_me)
                    AND (sh.id IS NOT NULL
                         OR (core.waiter_capacity(u.role_code, u.max_tables) > 0
                             AND EXISTS (SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = p_branch_id)
                             AND NOT EXISTS (SELECT 1 FROM core.staff_shifts o WHERE o.user_id = u.id AND o.ended_at IS NULL)))), '[]'));
END $$;

-- Assign a table to someone (NULL = nobody). Taking it yourself needs only
-- service.operate; giving it to someone else needs service.assign.
CREATE OR REPLACE FUNCTION app.session_assign(p_session_id uuid, p_waiter_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s core.table_sessions; v_label text;
BEGIN
    IF p_waiter_id IS NOT NULL AND p_waiter_id = core.ctx_user_id() THEN
        PERFORM core.assert_permission('service.operate');
    ELSE
        PERFORM core.assert_permission('service.assign');
    END IF;
    SELECT * INTO s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed' FOR UPDATE;
    IF s.id IS NULL THEN RAISE EXCEPTION 'This table is not open' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(s.branch_id);
    IF s.waiter_id IS NOT DISTINCT FROM p_waiter_id THEN RETURN; END IF;
    -- Giving a table to someone who has not started their shift starts it
    -- (they are clearly working); a shift at another branch must end first.
    IF p_waiter_id IS NOT NULL AND (app._open_shift(p_waiter_id)).branch_id IS DISTINCT FROM s.branch_id THEN
        PERFORM app._shift_start(p_waiter_id, s.branch_id);
        SELECT * INTO s FROM core.table_sessions WHERE id = s.id;     -- the new shift may have picked it up
        IF s.waiter_id IS NOT DISTINCT FROM p_waiter_id THEN RETURN; END IF;
    END IF;
    UPDATE core.table_sessions SET waiter_id = p_waiter_id, assigned_at = CASE WHEN p_waiter_id IS NULL THEN NULL ELSE now() END
     WHERE id = s.id;
    UPDATE core.service_requests SET assigned_to = p_waiter_id WHERE session_id = s.id AND status <> 'resolved';
    SELECT label INTO v_label FROM core.tables WHERE id = s.table_id;
    PERFORM core.audit('table.assigned', 'table_session', s.id,
        jsonb_build_object('table', v_label, 'from', s.waiter_id, 'to', p_waiter_id,
                           'how', CASE WHEN p_waiter_id = core.ctx_user_id() THEN 'self' ELSE 'manager' END), s.branch_id);
    PERFORM core.emit('table.assigned', s.branch_id, s.id, jsonb_build_object(
        'sessionId', s.id, 'tableLabel', v_label, 'waiterId', p_waiter_id,
        'waiterName', (SELECT full_name FROM core.users WHERE id = p_waiter_id),
        'how', CASE WHEN p_waiter_id = core.ctx_user_id() THEN 'self' ELSE 'manager' END));
    IF p_waiter_id IS NOT NULL THEN PERFORM core.notify_guest_waiter(s.tenant_id, s.branch_id, s.id, p_waiter_id); END IF;
END $$;

-- Auto or manual assignment, and how long a call waits for its waiter before
-- everyone on the floor sees it.
CREATE OR REPLACE FUNCTION app.branch_assignment_set(p_branch_id uuid, p_mode text, p_escalate_seconds int)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_assigned int := 0;
BEGIN
    PERFORM core.assert_permission('service.assign');
    PERFORM core.assert_branch(p_branch_id);
    IF p_mode NOT IN ('auto', 'manual') OR p_escalate_seconds NOT BETWEEN 15 AND 900 THEN
        RAISE EXCEPTION 'Choose auto or manual, and a wait between 15 seconds and 15 minutes' USING ERRCODE = 'DC400', HINT = 'invalid';
    END IF;
    UPDATE core.branches SET assign_mode = p_mode, call_escalate_seconds = p_escalate_seconds WHERE id = p_branch_id;
    IF p_mode = 'auto' THEN v_assigned := core.assign_fill(p_branch_id); END IF;
    PERFORM core.audit('branch.assignment_set', 'branch', p_branch_id,
        jsonb_build_object('mode', p_mode, 'escalateSeconds', p_escalate_seconds), p_branch_id);
    RETURN jsonb_build_object('mode', p_mode, 'escalateSeconds', p_escalate_seconds, 'assigned', v_assigned);
END $$;

-- How many tables someone serves at once (NULL = role default). Returns the
-- person's record version (it changes when the limit does).
DROP FUNCTION IF EXISTS app.staff_set_capacity(uuid, int);
CREATE OR REPLACE FUNCTION app.staff_set_capacity(p_user_id uuid, p_max_tables int)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_old int; v_version int;
BEGIN
    PERFORM core.assert_permission('staff.manage');
    IF p_user_id <> core.ctx_user_id() THEN PERFORM app._assert_can_manage_user(p_user_id); END IF;
    IF p_max_tables IS NOT NULL AND p_max_tables NOT BETWEEN 0 AND 50 THEN
        RAISE EXCEPTION 'Tables at once must be between 0 and 50' USING ERRCODE = 'DC400', HINT = 'max_tables';
    END IF;
    SELECT max_tables, version INTO v_old, v_version FROM core.users WHERE id = p_user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Staff member not found' USING ERRCODE = 'DC404'; END IF;
    IF v_old IS NOT DISTINCT FROM p_max_tables THEN RETURN v_version; END IF;
    UPDATE core.users SET max_tables = p_max_tables WHERE id = p_user_id RETURNING version INTO v_version;
    PERFORM core.audit('staff.capacity_set', 'user', p_user_id, jsonb_build_object('from', v_old, 'to', p_max_tables));
    -- More room may mean waiting tables can now be served.
    IF (app._open_shift(p_user_id)).id IS NOT NULL THEN PERFORM core.assign_fill((app._open_shift(p_user_id)).branch_id); END IF;
    RETURN v_version;
END $$;

-- Attendance: shifts in a date range (branch-local days), with minutes worked.
CREATE OR REPLACE FUNCTION app.shifts_list(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tz text;
BEGIN
    PERFORM core.assert_permission('staff.read');
    PERFORM core.assert_branch(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    RETURN jsonb_build_object(
        'onShiftNow', (SELECT count(*) FROM core.staff_shifts WHERE branch_id = p_branch_id AND ended_at IS NULL),
        'people', coalesce((SELECT jsonb_agg(p ORDER BY p->>'name') FROM (
            SELECT jsonb_build_object('userId', u.id, 'name', u.full_name, 'roleName', r.name,
                       'shifts', count(*), 'minutes', round(sum(extract(epoch FROM coalesce(sh.ended_at, now()) - sh.started_at)) / 60),
                       'days', count(DISTINCT (sh.started_at AT TIME ZONE v_tz)::date),
                       'onShift', bool_or(sh.ended_at IS NULL)) AS p
              FROM core.staff_shifts sh JOIN core.users u ON u.id = sh.user_id JOIN core.roles r ON r.code = u.role_code
             WHERE sh.branch_id = p_branch_id AND sh.started_at >= p_from::timestamp AT TIME ZONE v_tz AND sh.started_at < (p_to + 1)::timestamp AT TIME ZONE v_tz
             GROUP BY u.id, u.full_name, r.name) x), '[]'),
        'shifts', coalesce((SELECT jsonb_agg(jsonb_build_object(
                        'id', sh.id, 'userId', sh.user_id, 'name', u.full_name, 'startedAt', sh.started_at, 'endedAt', sh.ended_at,
                        'minutes', round(extract(epoch FROM coalesce(sh.ended_at, now()) - sh.started_at) / 60),
                        'note', sh.end_note, 'endedBySomeoneElse', sh.ended_by IS NOT NULL AND sh.ended_by <> sh.user_id)
                        ORDER BY sh.started_at DESC)
                    FROM (SELECT * FROM core.staff_shifts s WHERE s.branch_id = p_branch_id
                            AND s.started_at >= p_from::timestamp AT TIME ZONE v_tz AND s.started_at < (p_to + 1)::timestamp AT TIME ZONE v_tz
                          ORDER BY s.started_at DESC LIMIT 300) sh JOIN core.users u ON u.id = sh.user_id), '[]'));
END $$;

-- Staff performance for a date range (branch-local days):
--   hours on shift, tables served, guests, orders, sales on their tables,
--   calls (answered by them, how fast, missed), guest ratings.
CREATE OR REPLACE FUNCTION app.report_staff(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    RETURN (
        WITH br AS (SELECT id, timezone, call_escalate_seconds FROM core.branches WHERE id = ANY (v_branches)),
        sess AS (
            SELECT s.* FROM core.table_sessions s JOIN br ON br.id = s.branch_id
             WHERE s.waiter_id IS NOT NULL AND s.opened_at >= p_from::timestamp AT TIME ZONE br.timezone AND s.opened_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
        ), calls AS (
            SELECT q.*, br.call_escalate_seconds AS target FROM core.service_requests q JOIN br ON br.id = q.branch_id
             WHERE q.created_at >= p_from::timestamp AT TIME ZONE br.timezone AND q.created_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
        ), shifts AS (
            SELECT sh.* FROM core.staff_shifts sh JOIN br ON br.id = sh.branch_id
             WHERE sh.started_at >= p_from::timestamp AT TIME ZONE br.timezone AND sh.started_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
        ), people AS (
            SELECT DISTINCT x.uid FROM (
                SELECT waiter_id AS uid FROM sess UNION SELECT assigned_to FROM calls WHERE assigned_to IS NOT NULL
                UNION SELECT acknowledged_by FROM calls WHERE acknowledged_by IS NOT NULL UNION SELECT user_id FROM shifts) x
        ), on_shift AS (
            SELECT user_id, sum(extract(epoch FROM coalesce(ended_at, now()) - started_at)) AS secs FROM shifts GROUP BY 1
        ), served AS (
            SELECT waiter_id, count(*) AS n FROM sess GROUP BY 1
        ), seated AS (
            SELECT sess.waiter_id, count(*) AS n FROM sess JOIN core.session_guests g ON g.session_id = sess.id GROUP BY 1
        ), ordered AS (
            SELECT sess.waiter_id, count(*) AS n FROM sess JOIN core.orders o ON o.session_id = sess.id WHERE o.status <> 'cancelled' GROUP BY 1
        ), sold AS (
            SELECT sess.waiter_id, sum(b.total) AS total FROM sess JOIN core.bills b ON b.session_id = sess.id WHERE b.status = 'paid' GROUP BY 1
        ), rated AS (
            SELECT sess.waiter_id, round(avg(rv.rating), 2) AS rating, count(*) AS n FROM core.reviews rv JOIN sess ON sess.id = rv.session_id GROUP BY 1
        ), rows AS (
            SELECT u.id, u.full_name, r.name AS role_name,
                round(coalesce(on_shift.secs, 0) / 3600, 1) AS hours,
                coalesce(served.n, 0) AS tables,
                coalesce(seated.n, 0) AS guests,
                coalesce(ordered.n, 0) AS orders,
                coalesce(sold.total, 0) AS sales,
                (SELECT count(*) FROM calls WHERE assigned_to = u.id) AS calls,
                (SELECT count(*) FROM calls WHERE acknowledged_by = u.id) AS answered,
                (SELECT round(avg(extract(epoch FROM acknowledged_at - created_at))) FROM calls WHERE acknowledged_by = u.id) AS avg_response,
                (SELECT count(*) FROM calls WHERE acknowledged_by = u.id AND acknowledged_at - created_at <= make_interval(secs => target)) AS on_time,
                -- Sent to them, not answered by them in time (calls still within their time don't count).
                (SELECT count(*) FROM calls WHERE assigned_to = u.id
                    AND NOT coalesce(acknowledged_by = u.id AND acknowledged_at - created_at <= make_interval(secs => target), false)
                    AND (acknowledged_at IS NOT NULL OR now() - created_at > make_interval(secs => target))) AS missed,
                rated.rating,
                coalesce(rated.n, 0) AS reviews
              FROM people p JOIN core.users u ON u.id = p.uid JOIN core.roles r ON r.code = u.role_code
              LEFT JOIN on_shift ON on_shift.user_id = u.id LEFT JOIN served ON served.waiter_id = u.id LEFT JOIN seated ON seated.waiter_id = u.id
              LEFT JOIN ordered ON ordered.waiter_id = u.id LEFT JOIN sold ON sold.waiter_id = u.id LEFT JOIN rated ON rated.waiter_id = u.id
        )
        SELECT jsonb_build_object(
            'from', p_from, 'to', p_to,
            'head', app._report_head(v_branches, p_from, p_to),   -- db/functions/R__61
            'totals', jsonb_build_object(
                'calls', (SELECT count(*) FROM calls),
                'answered', (SELECT count(*) FROM calls WHERE acknowledged_at IS NOT NULL),
                'avgResponse', (SELECT round(avg(extract(epoch FROM acknowledged_at - created_at))) FROM calls WHERE acknowledged_at IS NOT NULL),
                'onTime', (SELECT count(*) FROM calls WHERE acknowledged_at - created_at <= make_interval(secs => target)),
                'unassignedTables', (SELECT count(*) FROM core.table_sessions s JOIN br ON br.id = s.branch_id
                                      WHERE s.waiter_id IS NULL AND s.status = 'closed'
                                        AND s.opened_at >= p_from::timestamp AT TIME ZONE br.timezone AND s.opened_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone),
                'hours', (SELECT coalesce(sum(hours), 0) FROM rows)),
            'people', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'userId', id, 'name', full_name, 'roleName', role_name, 'hours', hours, 'tables', tables, 'guests', guests,
                    'orders', orders, 'sales', sales::text,
                    'salesPerHour', CASE WHEN hours > 0 THEN round(sales / hours, 2)::text END,
                    'calls', calls, 'answered', answered, 'avgResponse', avg_response, 'onTime', on_time, 'missed', missed,
                    'rating', rating, 'reviews', reviews)
                    ORDER BY sales DESC, tables DESC, full_name) FROM rows), '[]'))
    );
END $$;

COMMIT;
