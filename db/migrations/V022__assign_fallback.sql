-- =============================================================================
-- V022 — Auto assignment always finds someone on shift, and guests are told.
--
--   * Waiters with room come first (lightest load, then who waited longest).
--   * If nobody has room, the least busy waiter on shift takes it anyway
--     (over their limit) rather than the table waiting.
--   * Only if no waiter is on shift does it go to someone else on shift who
--     does not normally take tables (a manager or the owner).
--   * The guest's phone gets 'waiter.assigned' with the first name only.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '022') THEN
        RAISE EXCEPTION 'Migration V022 is already applied';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION core.assign_pick_waiter(p_branch_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT w.user_id FROM (
        SELECT sh.user_id, sh.started_at, core.waiter_capacity(u.role_code, u.max_tables) AS cap,
               (SELECT count(*) FROM core.table_sessions s WHERE s.waiter_id = sh.user_id AND s.status <> 'closed') AS load,
               (SELECT max(s.assigned_at) FROM core.table_sessions s WHERE s.waiter_id = sh.user_id) AS last_at
          FROM core.staff_shifts sh JOIN core.users u ON u.id = sh.user_id
         WHERE sh.branch_id = p_branch_id AND sh.ended_at IS NULL
           AND u.status = 'active' AND u.archived_at IS NULL
    ) w
    ORDER BY (w.cap > 0 AND w.load < w.cap) DESC,       -- room to spare
             (w.cap > 0) DESC,                           -- then waiters over their limit
             w.load::numeric / greatest(w.cap, 1),       -- then the lightest load
             w.last_at NULLS FIRST, w.started_at
    LIMIT 1
$$;

-- The guest's phone learns who is serving them (first name only).
CREATE FUNCTION core.notify_guest_waiter(p_tenant_id uuid, p_branch_id uuid, p_session_id uuid, p_waiter_id uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.outbox_events (tenant_id, branch_id, session_id, topic, payload)
    SELECT p_tenant_id, p_branch_id, p_session_id, 'waiter.assigned',
           jsonb_build_object('name', nullif(split_part(btrim(u.full_name), ' ', 1), ''))
      FROM core.users u WHERE u.id = p_waiter_id
$$;
GRANT EXECUTE ON FUNCTION core.notify_guest_waiter(uuid, uuid, uuid, uuid) TO dinecore_exec;

CREATE OR REPLACE FUNCTION core.assign_fill(p_branch_id uuid) RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s record; v_w uuid; v_n int := 0;
BEGIN
    IF (SELECT assign_mode FROM core.branches WHERE id = p_branch_id) IS DISTINCT FROM 'auto' THEN RETURN 0; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('assign:' || p_branch_id::text, 0));
    FOR v_s IN SELECT s.id, s.tenant_id, s.table_id FROM core.table_sessions s
                WHERE s.branch_id = p_branch_id AND s.status <> 'closed' AND s.waiter_id IS NULL
                ORDER BY s.opened_at LOOP
        v_w := core.assign_pick_waiter(p_branch_id);
        EXIT WHEN v_w IS NULL;
        UPDATE core.table_sessions SET waiter_id = v_w, assigned_at = now() WHERE id = v_s.id;
        UPDATE core.service_requests SET assigned_to = v_w WHERE session_id = v_s.id AND status <> 'resolved' AND assigned_to IS NULL;
        INSERT INTO core.outbox_events (tenant_id, branch_id, session_id, topic, payload)
        VALUES (v_s.tenant_id, p_branch_id, v_s.id, 'table.assigned', jsonb_build_object(
            'sessionId', v_s.id, 'waiterId', v_w, 'how', 'auto',
            'tableLabel', (SELECT label FROM core.tables WHERE id = v_s.table_id),
            'waiterName', (SELECT full_name FROM core.users WHERE id = v_w)));
        PERFORM core.notify_guest_waiter(v_s.tenant_id, p_branch_id, v_s.id, v_w);
        v_n := v_n + 1;
    END LOOP;
    RETURN v_n;
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('022', 'assign_fallback');
COMMIT;
