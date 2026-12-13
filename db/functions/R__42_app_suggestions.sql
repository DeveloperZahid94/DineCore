-- =============================================================================
-- app.guest_suggestions: "often ordered together" for the guest's cart.
--
-- Looks at table sessions in this branch over the last 90 days that ordered
-- any dish in the cart, and counts what ELSE those tables ordered. Only dishes
-- seen with the cart on at least 2 different tables are suggested, and only if
-- they are available right now. Returns aggregates only: never who ordered.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app.guest_suggestions(p_item_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions;
BEGIN
    v_s := app._require_guest(false);
    IF p_item_ids IS NULL OR cardinality(p_item_ids) = 0 THEN RETURN '[]'; END IF;
    IF cardinality(p_item_ids) > 30 THEN
        RAISE EXCEPTION 'Too many dishes' USING ERRCODE = 'DC400', HINT = 'items';
    END IF;

    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('itemId', x.item_id, 'tables', x.n) ORDER BY x.n DESC)
          FROM (SELECT oi2.menu_item_id AS item_id, count(DISTINCT o2.session_id) AS n
                  FROM core.orders o1
                  JOIN core.order_items oi1 ON oi1.order_id = o1.id
                  JOIN core.orders o2 ON o2.session_id = o1.session_id AND o2.status <> 'cancelled'
                  JOIN core.order_items oi2 ON oi2.order_id = o2.id AND oi2.status <> 'cancelled'
                  JOIN core.menu_items mi ON mi.id = oi2.menu_item_id
                 WHERE o1.branch_id = v_s.branch_id
                   AND o1.placed_at > now() - interval '90 days'
                   AND o1.status <> 'cancelled' AND oi1.status <> 'cancelled'
                   AND oi1.menu_item_id = ANY (p_item_ids)
                   AND NOT (oi2.menu_item_id = ANY (p_item_ids))
                   AND mi.archived_at IS NULL AND mi.is_available
                   AND NOT EXISTS (SELECT 1 FROM core.menu_item_branch_settings b
                                    WHERE b.item_id = mi.id AND b.branch_id = v_s.branch_id AND NOT b.is_available)
                 GROUP BY oi2.menu_item_id
                HAVING count(DISTINCT o2.session_id) >= 2
                 ORDER BY count(DISTINCT o2.session_id) DESC
                 LIMIT 4) x), '[]');
END $$;

COMMIT;
