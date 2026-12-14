-- =============================================================================
-- V019 — Service staff: shifts, waiter capacity, table assignment, routed calls.
--
--   staff_shifts           clock in / clock out (also the attendance record
--                          payroll will use). One open shift per person.
--   users.max_tables       how many tables someone serves at once. NULL means
--                          the role default: waiters 4, everyone else 0 (no
--                          tables unless a number is set).
--   branches.assign_mode   'auto': open tables go to the on-shift waiter with
--                          the lightest load; 'manual': managers assign.
--   table_sessions.waiter_id / assigned_at   who serves the table now.
--   service_requests.assigned_to   the waiter a call was sent to; after
--                          branches.call_escalate_seconds it shows to everyone.
--
-- Auto-assignment runs in the database (triggers below), so it covers every
-- way a table opens: a guest scanning the QR, or staff opening it.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '019') THEN
        RAISE EXCEPTION 'Migration V019 is already applied';
    END IF;
END $$;

ALTER TABLE core.branches
    ADD COLUMN assign_mode text NOT NULL DEFAULT 'auto' CHECK (assign_mode IN ('auto', 'manual')),
    ADD COLUMN call_escalate_seconds int NOT NULL DEFAULT 90 CHECK (call_escalate_seconds BETWEEN 15 AND 900);

ALTER TABLE core.users ADD COLUMN max_tables int CHECK (max_tables BETWEEN 0 AND 50);

ALTER TABLE core.table_sessions
    ADD COLUMN waiter_id uuid REFERENCES core.users (id),
    ADD COLUMN assigned_at timestamptz;
CREATE INDEX sessions_waiter_open_idx ON core.table_sessions (waiter_id) WHERE status <> 'closed';
CREATE INDEX sessions_waiter_day_idx ON core.table_sessions (tenant_id, waiter_id, opened_at);

ALTER TABLE core.service_requests ADD COLUMN assigned_to uuid REFERENCES core.users (id);
CREATE INDEX service_requests_assigned_idx ON core.service_requests (tenant_id, assigned_to, created_at);

CREATE TABLE core.staff_shifts (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    user_id     uuid        NOT NULL REFERENCES core.users (id),
    started_at  timestamptz NOT NULL DEFAULT now(),
    ended_at    timestamptz,
    started_by  uuid        NOT NULL,
    ended_by    uuid,
    end_note    text        CHECK (length(end_note) <= 200),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id),
    CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX one_open_shift_per_user ON core.staff_shifts (user_id) WHERE ended_at IS NULL;
CREATE INDEX staff_shifts_branch_time_idx ON core.staff_shifts (tenant_id, branch_id, started_at);
CREATE INDEX staff_shifts_open_idx ON core.staff_shifts (branch_id) WHERE ended_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON core.staff_shifts TO dinecore_exec;
ALTER TABLE core.staff_shifts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.staff_shifts TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

-- ---------------------------------------------------------------- auto-assignment

-- Tables someone serves at once (role default when not set).
CREATE FUNCTION core.waiter_capacity(p_role text, p_max int) RETURNS int
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce(p_max, CASE WHEN p_role = 'waiter' THEN 4 ELSE 0 END) $$;

-- The on-shift person who should get the next table: room to spare, lightest
-- load, then whoever has waited longest for a table.
CREATE FUNCTION core.assign_pick_waiter(p_branch_id uuid) RETURNS uuid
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
    WHERE w.cap > 0 AND w.load < w.cap
    ORDER BY w.load::numeric / w.cap, w.last_at NULLS FIRST, w.started_at
    LIMIT 1
$$;

-- Give every unassigned open table in the branch a waiter, oldest table first,
-- while anyone has room (auto mode only). Returns how many were assigned.
CREATE FUNCTION core.assign_fill(p_branch_id uuid) RETURNS int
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
        v_n := v_n + 1;
    END LOOP;
    RETURN v_n;
END $$;
GRANT EXECUTE ON FUNCTION core.assign_fill(uuid) TO dinecore_exec;
GRANT EXECUTE ON FUNCTION core.assign_pick_waiter(uuid) TO dinecore_exec;
GRANT EXECUTE ON FUNCTION core.waiter_capacity(text, int) TO dinecore_exec;

-- A new table, or a table that just closed (someone has room again).
CREATE FUNCTION core.tg_session_assign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assign_fill(NEW.branch_id);
    RETURN NULL;
END $$;
CREATE TRIGGER sessions_assign_on_open AFTER INSERT ON core.table_sessions
    FOR EACH ROW EXECUTE FUNCTION core.tg_session_assign();
CREATE TRIGGER sessions_assign_on_close AFTER UPDATE OF status ON core.table_sessions
    FOR EACH ROW WHEN (NEW.status = 'closed' AND OLD.status <> 'closed' AND OLD.waiter_id IS NOT NULL)
    EXECUTE FUNCTION core.tg_session_assign();

INSERT INTO meta.schema_migrations (version, name) VALUES ('019', 'service_staff');
COMMIT;
