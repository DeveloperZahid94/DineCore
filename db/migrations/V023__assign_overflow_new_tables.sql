-- =============================================================================
-- V023 — Over-limit assignment only for a table that has just opened.
--
-- V022 let the waiting list overflow too, so whoever started their shift
-- first took every waiting table. Now:
--   * picking up waiting tables (a shift starts, a table closes, auto is
--     switched on, a limit is raised) stays within each person's limit;
--   * a table that has just opened, when nobody on shift has room, goes to
--     the least busy person on shift (over their limit) instead of waiting.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '023') THEN
        RAISE EXCEPTION 'Migration V023 is already applied';
    END IF;
END $$;

-- Someone on shift for a table. p_overflow = false: only people with room.
CREATE FUNCTION core.assign_pick(p_branch_id uuid, p_overflow boolean) RETURNS uuid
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
    WHERE p_overflow OR (w.cap > 0 AND w.load < w.cap)
    ORDER BY (w.cap > 0 AND w.load < w.cap) DESC,       -- room to spare
             (w.cap > 0) DESC,                           -- then waiters over their limit
             w.load::numeric / greatest(w.cap, 1),       -- then the lightest load
             w.last_at NULLS FIRST, w.started_at
    LIMIT 1
$$;
GRANT EXECUTE ON FUNCTION core.assign_pick(uuid, boolean) TO dinecore_exec;

-- Kept for anything calling the old name: people with room only.
CREATE OR REPLACE FUNCTION core.assign_pick_waiter(p_branch_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT core.assign_pick(p_branch_id, false) $$;

-- Give one open, unassigned table to someone (and tell staff and the guest).
CREATE FUNCTION core.assign_session(p_session_id uuid, p_overflow boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s core.table_sessions; v_w uuid;
BEGIN
    SELECT * INTO s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed' AND waiter_id IS NULL;
    IF s.id IS NULL THEN RETURN false; END IF;
    v_w := core.assign_pick(s.branch_id, p_overflow);
    IF v_w IS NULL THEN RETURN false; END IF;
    UPDATE core.table_sessions SET waiter_id = v_w, assigned_at = now() WHERE id = s.id;
    UPDATE core.service_requests SET assigned_to = v_w WHERE session_id = s.id AND status <> 'resolved' AND assigned_to IS NULL;
    INSERT INTO core.outbox_events (tenant_id, branch_id, session_id, topic, payload)
    VALUES (s.tenant_id, s.branch_id, s.id, 'table.assigned', jsonb_build_object(
        'sessionId', s.id, 'waiterId', v_w, 'how', 'auto',
        'tableLabel', (SELECT label FROM core.tables WHERE id = s.table_id),
        'waiterName', (SELECT full_name FROM core.users WHERE id = v_w)));
    PERFORM core.notify_guest_waiter(s.tenant_id, s.branch_id, s.id, v_w);
    RETURN true;
END $$;

-- Waiting tables, oldest first, within everyone's limit.
CREATE OR REPLACE FUNCTION core.assign_fill(p_branch_id uuid) RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid; v_n int := 0;
BEGIN
    IF (SELECT assign_mode FROM core.branches WHERE id = p_branch_id) IS DISTINCT FROM 'auto' THEN RETURN 0; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('assign:' || p_branch_id::text, 0));
    FOR v_id IN SELECT s.id FROM core.table_sessions s
                 WHERE s.branch_id = p_branch_id AND s.status <> 'closed' AND s.waiter_id IS NULL
                 ORDER BY s.opened_at LOOP
        EXIT WHEN NOT core.assign_session(v_id, false);
        v_n := v_n + 1;
    END LOOP;
    RETURN v_n;
END $$;

-- A new table: waiting tables first (within limits), then this one, even
-- over someone's limit if nobody has room. A closed table: waiting ones only.
CREATE OR REPLACE FUNCTION core.tg_session_assign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assign_fill(NEW.branch_id);
    IF TG_OP = 'INSERT' AND (SELECT assign_mode FROM core.branches WHERE id = NEW.branch_id) = 'auto' THEN
        PERFORM core.assign_session(NEW.id, true);
    END IF;
    RETURN NULL;
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('023', 'assign_overflow_new_tables');
COMMIT;
