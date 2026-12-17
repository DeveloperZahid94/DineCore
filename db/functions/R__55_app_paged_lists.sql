-- =============================================================================
-- app.* paged lists: one page of rows plus the total, so screens can show
-- "51–100 of 1,234" and page numbers. Search runs on the server (all rows),
-- not just on the page that was loaded.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Orders of a branch. p_scope: active | today | all.
-- p_q: "#12" = order 12 only; "12" = order 12 or table 12; "Table 5" / "T5" = that table.
-- p_status: waiting | kitchen | ready | served | cancelled (NULL = all); counts per
-- status come back too. Waiters get only orders on tables assigned to them.
DROP FUNCTION IF EXISTS app.orders_page(uuid, text, text, int, int);
CREATE OR REPLACE FUNCTION app.orders_page(p_branch_id uuid, p_scope text, p_q text, p_limit int, p_offset int,
                                           p_status text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tz text; v_hash boolean := trim(coalesce(p_q, '')) LIKE '#%';
    v_own boolean := app._own_tables_only();   -- once, not once per order
    v_q text := nullif(regexp_replace(trim(coalesce(p_q, '')), '^#', ''), '');
    v_limit int := least(greatest(coalesce(p_limit, 25), 1), 200); v_offset int := greatest(coalesce(p_offset, 0), 0);
BEGIN
    PERFORM core.assert_permission('order.read');
    PERFORM core.assert_branch(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    IF length(v_q) > 40 THEN v_q := left(v_q, 40); END IF;
    RETURN (
        WITH a AS (
            SELECT o.id, o.placed_at,
                   CASE WHEN o.status IN ('awaiting_confirmation', 'pending') THEN 'waiting'
                        WHEN o.status IN ('accepted', 'preparing') THEN 'kitchen'
                        WHEN o.status = 'ready' THEN 'ready'
                        WHEN o.status IN ('served', 'completed') THEN 'served'
                        ELSE 'cancelled' END AS grp
              FROM core.orders o
             WHERE o.branch_id = p_branch_id
               -- Waiters: only orders on tables assigned to them.
               AND (NOT v_own
                    OR EXISTS (SELECT 1 FROM core.table_sessions s WHERE s.id = o.session_id AND s.waiter_id = core.ctx_user_id()))
               AND CASE p_scope
                     WHEN 'active' THEN o.status NOT IN ('served', 'completed', 'cancelled')
                     WHEN 'today'  THEN o.order_day = (now() AT TIME ZONE v_tz)::date
                     ELSE true END
               AND (v_q IS NULL
                    OR (NOT v_hash AND o.table_id IN (SELECT t.id FROM core.tables t WHERE t.branch_id = p_branch_id
                                       AND (lower(t.label) = lower(v_q) OR lower('table ' || t.label) = lower(v_q))))
                    OR (v_q ~ '^\d{1,9}$' AND o.order_number = v_q::int))
        ), f AS (
            SELECT * FROM a WHERE p_status IS NULL OR a.grp = p_status
        ), page AS (
            SELECT id, placed_at FROM f ORDER BY placed_at DESC, id DESC LIMIT v_limit OFFSET v_offset
        )
        SELECT jsonb_build_object(
            'total', (SELECT count(*) FROM f),
            'counts', (SELECT jsonb_build_object('all', count(*),
                           'waiting', count(*) FILTER (WHERE grp = 'waiting'), 'kitchen', count(*) FILTER (WHERE grp = 'kitchen'),
                           'ready', count(*) FILTER (WHERE grp = 'ready'), 'served', count(*) FILTER (WHERE grp = 'served'),
                           'cancelled', count(*) FILTER (WHERE grp = 'cancelled')) FROM a),
            'items', coalesce((SELECT jsonb_agg(app._order_doc(page.id, true) ORDER BY page.placed_at DESC, page.id DESC) FROM page), '[]'))
    );
END $$;

-- Audit log, newest first. p_q matches the action (e.g. "payment", "bill.void"),
-- what it was about, or who did it; p_actions adds actions whose on-screen name
-- matched (e.g. "Table opened" -> session.opened). Optional time window.
DROP FUNCTION IF EXISTS app.audit_page(text, timestamptz, timestamptz, int, int);
CREATE OR REPLACE FUNCTION app.audit_page(p_q text, p_actions text[], p_from timestamptz, p_to timestamptz, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_q text := nullif(trim(coalesce(p_q, '')), '');
    v_limit int := least(greatest(coalesce(p_limit, 50), 1), 200); v_offset int := greatest(coalesce(p_offset, 0), 0);
BEGIN
    PERFORM core.assert_permission('audit.read');
    IF length(v_q) > 60 THEN v_q := left(v_q, 60); END IF;
    -- "payment recorded" finds payment.recorded
    v_q := replace(v_q, ' ', '%');
    RETURN (
        -- Not materialized: the count skips the names, and the page stops after its own rows.
        WITH f AS NOT MATERIALIZED (
            SELECT a.*, u.full_name FROM core.audit_logs a LEFT JOIN core.users u ON u.id = a.actor_id
             WHERE (p_from IS NULL OR a.created_at >= p_from) AND (p_to IS NULL OR a.created_at < p_to)
               AND (v_q IS NULL OR a.action ILIKE '%' || v_q || '%' OR a.entity_type ILIKE '%' || v_q || '%'
                    OR u.full_name ILIKE '%' || v_q || '%' OR a.action = ANY (coalesce(p_actions[1:50], '{}')))
        ), page AS (
            SELECT * FROM f ORDER BY created_at DESC, id DESC LIMIT v_limit OFFSET v_offset
        )
        SELECT jsonb_build_object(
            'total', (SELECT count(*) FROM f),
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                'id', page.id, 'action', page.action, 'entityType', page.entity_type, 'entityId', page.entity_id,
                'actorType', page.actor_type, 'actorName', page.full_name, 'branchId', page.branch_id,
                'data', page.data, 'ip', host(page.ip), 'createdAt', page.created_at) ORDER BY page.created_at DESC, page.id DESC)
              FROM page), '[]'))
    );
END $$;

-- WhatsApp delivery log, newest first, optionally one status.
CREATE OR REPLACE FUNCTION app.whatsapp_log_page(p_status text, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_limit int := least(greatest(coalesce(p_limit, 25), 1), 200); v_offset int := greatest(coalesce(p_offset, 0), 0);
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    RETURN jsonb_build_object(
        'total', (SELECT count(*) FROM core.whatsapp_messages WHERE p_status IS NULL OR status = p_status),
        'items', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', m.id, 'kind', m.kind, 'to', m.phone_hint, 'status', m.status, 'attempts', m.attempts,
                'provider', m.provider, 'error', m.error, 'createdAt', m.created_at, 'sentAt', m.sent_at,
                'branch', (SELECT name FROM core.branches b WHERE b.id = m.branch_id),
                'summary', CASE m.kind
                    WHEN 'receipt' THEN 'Receipt ' || (m.params->>'billNumber')
                    WHEN 'order_confirmed' THEN 'Order #' || (m.params->>'orderNumber') || ' received'
                    WHEN 'order_ready' THEN 'Order #' || (m.params->>'orderNumber') || ' ready'
                    WHEN 'order_cancelled' THEN 'Order #' || (m.params->>'orderNumber') || ' cancelled'
                    WHEN 'reservation_confirmed' THEN 'Booking ' || (m.params->>'when')
                    WHEN 'reservation_cancelled' THEN 'Booking cancelled ' || (m.params->>'when')
                    ELSE m.kind END) ORDER BY m.created_at DESC, m.id DESC)
            FROM (SELECT * FROM core.whatsapp_messages WHERE p_status IS NULL OR status = p_status
                   ORDER BY created_at DESC, id DESC LIMIT v_limit OFFSET v_offset) m), '[]'));
END $$;

COMMIT;
