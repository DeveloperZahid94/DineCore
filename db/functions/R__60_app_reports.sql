-- =============================================================================
-- app.* dashboard & reports. Dates are the BRANCH-LOCAL day (its IANA timezone).
-- p_branch_id NULL = every branch the user may see.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Branches in scope for a report (validates access when one is given).
CREATE OR REPLACE FUNCTION app._report_branches(p_branch_id uuid) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('report.read');
    IF p_branch_id IS NOT NULL THEN
        PERFORM core.assert_branch(p_branch_id);
        RETURN ARRAY[p_branch_id];
    END IF;
    RETURN coalesce((SELECT array_agg(b.id) FROM core.branches b WHERE b.archived_at IS NULL
                     AND (core.has_permission('branch.all') OR EXISTS (
                          SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = core.ctx_user_id() AND a.branch_id = b.id))),
                    '{}');
END $$;
REVOKE EXECUTE ON FUNCTION app._report_branches(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._check_range(p_from date, p_to date) RETURNS void
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 366 THEN
        RAISE EXCEPTION 'Choose a date range of at most one year' USING ERRCODE = 'DC400', HINT = 'range';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._check_range(date, date) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Live dashboard for one branch ("today" in the branch's timezone).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.dashboard(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tz text; v_today date; v_start timestamptz;
BEGIN
    PERFORM app._report_branches(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    v_today := (now() AT TIME ZONE v_tz)::date;
    v_start := v_today::timestamp AT TIME ZONE v_tz;
    RETURN jsonb_build_object(
        'date', v_today,
        'salesToday', (SELECT coalesce(sum(total), 0)::text FROM core.bills
                       WHERE branch_id = p_branch_id AND status = 'paid' AND paid_at >= v_start),
        'cashToday', (SELECT coalesce(sum(amount), 0)::text FROM core.payments
                      WHERE branch_id = p_branch_id AND status = 'completed' AND recorded_at >= v_start),
        'ordersToday', (SELECT count(*) FROM core.orders WHERE branch_id = p_branch_id AND order_day = v_today),
        'cancelledToday', (SELECT count(*) FROM core.orders WHERE branch_id = p_branch_id AND order_day = v_today AND status = 'cancelled'),
        'activeOrders', (SELECT count(*) FROM core.orders WHERE branch_id = p_branch_id
                         AND status IN ('awaiting_confirmation','pending','accepted','preparing','ready')),
        'pendingKitchen', (SELECT count(*) FROM core.kitchen_tickets WHERE branch_id = p_branch_id AND status IN ('new','accepted')),
        'preparing', (SELECT count(*) FROM core.kitchen_tickets WHERE branch_id = p_branch_id AND status = 'preparing'),
        'readyOrders', (SELECT count(*) FROM core.orders WHERE branch_id = p_branch_id AND status = 'ready'),
        'occupiedTables', (SELECT count(*) FROM core.table_sessions WHERE branch_id = p_branch_id AND status <> 'closed'),
        'totalTables', (SELECT count(*) FROM core.tables WHERE branch_id = p_branch_id AND archived_at IS NULL AND is_active),
        'billRequests', (SELECT count(*) FROM core.service_requests WHERE branch_id = p_branch_id AND kind = 'bill' AND status <> 'resolved'),
        'openRequests', (SELECT count(*) FROM core.service_requests WHERE branch_id = p_branch_id AND status <> 'resolved'),
        'avgPrepMinutes', (SELECT round(avg(extract(epoch FROM ready_at - coalesce(released_at, created_at)) / 60)::numeric, 1)
                           FROM core.kitchen_tickets WHERE branch_id = p_branch_id AND ready_at >= v_start),
        'hourly', coalesce((SELECT jsonb_agg(jsonb_build_object('hour', h, 'orders', n) ORDER BY h)
                            FROM (SELECT extract(hour FROM placed_at AT TIME ZONE v_tz)::int AS h, count(*) AS n
                                  FROM core.orders WHERE branch_id = p_branch_id AND order_day = v_today AND status <> 'cancelled'
                                  GROUP BY 1) x), '[]'),
        'bestSellers', coalesce((SELECT jsonb_agg(jsonb_build_object('name', name, 'quantity', qty, 'revenue', rev::text)
                                                  ORDER BY qty DESC)
                                 FROM (SELECT oi.name, sum(oi.quantity) AS qty, sum(oi.line_total) AS rev
                                       FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
                                       WHERE o.branch_id = p_branch_id AND o.order_day = v_today
                                         AND oi.status <> 'cancelled' AND o.status <> 'cancelled'
                                       GROUP BY oi.name ORDER BY qty DESC LIMIT 5) x), '[]'));
END $$;

-- -----------------------------------------------------------------------------
-- Sales by day (paid bills).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_sales(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    RETURN jsonb_build_object(
        'days', coalesce((
            SELECT jsonb_agg(jsonb_build_object('day', day, 'bills', bills, 'subtotal', subtotal::text,
                                                'serviceCharge', service::text, 'tax', tax::text, 'total', total::text)
                             ORDER BY day)
            FROM (SELECT (b.paid_at AT TIME ZONE br.timezone)::date AS day, count(*) AS bills,
                         sum(b.subtotal) AS subtotal, sum(b.service_charge) AS service, sum(b.tax) AS tax, sum(b.total) AS total
                  FROM core.bills b JOIN core.branches br ON br.id = b.branch_id
                  WHERE b.status = 'paid' AND b.branch_id = ANY (v_branches)
                    AND b.paid_at >= p_from::timestamp AT TIME ZONE br.timezone AND b.paid_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
                  GROUP BY 1) d), '[]'),
        'byBranch', coalesce((
            SELECT jsonb_agg(jsonb_build_object('branchId', id, 'branchName', name, 'bills', bills, 'total', total::text)
                             ORDER BY total DESC)
            FROM (SELECT br.id, br.name, count(b.id) AS bills, coalesce(sum(b.total), 0) AS total
                  FROM core.branches br
                  LEFT JOIN core.bills b ON b.branch_id = br.id AND b.status = 'paid'
                       AND b.paid_at >= p_from::timestamp AT TIME ZONE br.timezone AND b.paid_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
                  WHERE br.id = ANY (v_branches)
                  GROUP BY br.id, br.name) x), '[]'));
END $$;

-- Orders summary (counts, cancellations, prep time).
CREATE OR REPLACE FUNCTION app.report_orders(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    RETURN (
        SELECT jsonb_build_object(
            'total', count(*),
            'completed', count(*) FILTER (WHERE status IN ('served', 'completed')),
            'cancelled', count(*) FILTER (WHERE status = 'cancelled'),
            'inProgress', count(*) FILTER (WHERE status NOT IN ('served', 'completed', 'cancelled')),
            'avgPrepMinutes', round(avg(extract(epoch FROM ready_at - placed_at) / 60)::numeric, 1),
            'cancelReasons', coalesce((SELECT jsonb_agg(jsonb_build_object('reason', r, 'count', n) ORDER BY n DESC)
                                       FROM (SELECT cancel_reason AS r, count(*) AS n FROM core.orders
                                             WHERE branch_id = ANY (v_branches) AND status = 'cancelled'
                                               AND order_day BETWEEN p_from AND p_to
                                             GROUP BY 1 ORDER BY 2 DESC LIMIT 10) x), '[]'))
        FROM core.orders
        WHERE branch_id = ANY (v_branches) AND order_day BETWEEN p_from AND p_to);
END $$;

CREATE OR REPLACE FUNCTION app.report_best_sellers(p_branch_id uuid, p_from date, p_to date, p_limit int DEFAULT 20)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('menuItemId', menu_item_id, 'name', name, 'quantity', qty,
                                            'revenue', rev::text, 'orders', orders) ORDER BY qty DESC)
        FROM (SELECT oi.menu_item_id, max(oi.name) AS name, sum(oi.quantity) AS qty, sum(oi.line_total) AS rev,
                     count(DISTINCT oi.order_id) AS orders
              FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
              WHERE o.branch_id = ANY (v_branches) AND o.order_day BETWEEN p_from AND p_to
                AND o.status <> 'cancelled' AND oi.status <> 'cancelled'
              GROUP BY oi.menu_item_id
              ORDER BY qty DESC
              LIMIT least(greatest(p_limit, 1), 100)) x), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.report_payments(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('day', day, 'method', method, 'count', n, 'amount', amount::text,
                                            'reversedCount', rn, 'reversedAmount', ramount::text) ORDER BY day, method)
        FROM (SELECT (p.recorded_at AT TIME ZONE br.timezone)::date AS day, p.method,
                     count(*) FILTER (WHERE p.status = 'completed') AS n,
                     coalesce(sum(p.amount) FILTER (WHERE p.status = 'completed'), 0) AS amount,
                     count(*) FILTER (WHERE p.status = 'reversed') AS rn,
                     coalesce(sum(p.amount) FILTER (WHERE p.status = 'reversed'), 0) AS ramount
              FROM core.payments p JOIN core.branches br ON br.id = p.branch_id
              WHERE p.branch_id = ANY (v_branches)
                AND p.recorded_at >= p_from::timestamp AT TIME ZONE br.timezone AND p.recorded_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
              GROUP BY 1, 2) x), '[]');
END $$;

COMMIT;
