-- =============================================================================
-- sys.* guest entry points (pre-tenant): resolve a QR, join a table session,
-- resolve a guest token into a context. Owned by dinecore_owner.
-- Every query is scoped explicitly by token; nothing is returned that a
-- person standing at the table could not already see.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION sys._accepting(p_tenant core.tenants, p_branch core.branches, p_table core.tables)
RETURNS text            -- NULL when accepting orders, otherwise the reason code
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN core.service_stopped(p_tenant.id) THEN 'service_stopped'
        WHEN p_tenant.status <> 'active' THEN 'restaurant_unavailable'
        WHEN core.plan_state(p_tenant) = 'ended' THEN 'restaurant_unavailable'
        WHEN NOT p_branch.is_active OR p_branch.archived_at IS NOT NULL THEN 'branch_closed'
        WHEN NOT p_table.is_active OR p_table.archived_at IS NOT NULL THEN 'table_unavailable'
    END
$$;
REVOKE EXECUTE ON FUNCTION sys._accepting(core.tenants, core.branches, core.tables) FROM dinecore_app;

-- What a QR code points to. No row => unknown or revoked QR.
CREATE OR REPLACE FUNCTION sys.qr_resolve(p_token text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_q  core.table_qr_tokens%ROWTYPE;
    v_t  core.tables%ROWTYPE;
    v_b  core.branches%ROWTYPE;
    v_tn core.tenants%ROWTYPE;
BEGIN
    IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{32,64}$' THEN RETURN NULL; END IF;
    SELECT * INTO v_q FROM core.table_qr_tokens WHERE token = p_token AND revoked_at IS NULL;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO v_t  FROM core.tables   WHERE id = v_q.table_id;
    SELECT * INTO v_b  FROM core.branches WHERE id = v_t.branch_id;
    SELECT * INTO v_tn FROM core.tenants  WHERE id = v_t.tenant_id;
    RETURN jsonb_build_object(
        'tenantId', v_tn.id,          -- for the API only, never sent to the guest
        'restaurantName', v_tn.name, 'brandColor', v_tn.brand_color, 'logoUrl', v_tn.logo_url,
        'branchName', v_b.name, 'tableLabel', v_t.label,
        'unavailableReason', sys._accepting(v_tn, v_b, v_t));
END $$;

-- Join (or open) the table's session. Returns the session id and tenant id.
CREATE OR REPLACE FUNCTION sys.guest_join(p_token text, p_guest_hash bytea)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_q       core.table_qr_tokens%ROWTYPE;
    v_t       core.tables%ROWTYPE;
    v_b       core.branches%ROWTYPE;
    v_tn      core.tenants%ROWTYPE;
    v_reason  text;
    v_session uuid;
    v_new     boolean := false;
BEGIN
    SELECT * INTO v_q FROM core.table_qr_tokens WHERE token = p_token AND revoked_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This QR code is not valid' USING ERRCODE = 'DC404', HINT = 'qr_invalid';
    END IF;
    SELECT * INTO v_t  FROM core.tables   WHERE id = v_q.table_id;
    SELECT * INTO v_b  FROM core.branches WHERE id = v_t.branch_id;
    SELECT * INTO v_tn FROM core.tenants  WHERE id = v_t.tenant_id;
    v_reason := sys._accepting(v_tn, v_b, v_t);
    IF v_reason IS NOT NULL THEN
        RAISE EXCEPTION 'This table is not accepting orders right now' USING ERRCODE = 'DC422', HINT = v_reason;
    END IF;

    -- Serialise with merges/transfers; a merged table's QR joins the main session.
    PERFORM 1 FROM core.tables WHERE id = v_t.id FOR SHARE;
    SELECT coalesce(
        (SELECT id FROM core.table_sessions WHERE table_id = v_t.id AND status <> 'closed'),
        (SELECT session_id FROM core.session_tables WHERE table_id = v_t.id AND released_at IS NULL))
      INTO v_session;
    IF v_session IS NULL THEN
        BEGIN
            INSERT INTO core.table_sessions (tenant_id, branch_id, table_id)
            VALUES (v_t.tenant_id, v_t.branch_id, v_t.id) RETURNING id INTO v_session;
            v_new := true;
        EXCEPTION WHEN unique_violation THEN   -- another guest opened it at the same moment
            SELECT id INTO v_session FROM core.table_sessions WHERE table_id = v_t.id AND status <> 'closed';
        END;
    END IF;

    IF (SELECT count(*) FROM core.session_guests WHERE session_id = v_session) >= 30 THEN
        RAISE EXCEPTION 'Too many devices have joined this table' USING ERRCODE = 'DC422', HINT = 'too_many_guests';
    END IF;
    INSERT INTO core.session_guests (tenant_id, session_id, token_hash) VALUES (v_t.tenant_id, v_session, p_guest_hash);

    IF v_new THEN
        INSERT INTO core.outbox_events (tenant_id, branch_id, session_id, topic, payload)
        VALUES (v_t.tenant_id, v_t.branch_id, v_session, 'table.session.opened',
                jsonb_build_object('sessionId', v_session, 'tableId', v_t.id, 'tableLabel', v_t.label));
    END IF;
    RETURN jsonb_build_object('sessionId', v_session,
                              'tableLabel', (SELECT t.label FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
                                              WHERE s.id = v_session));
END $$;

-- Guest token -> context. Returns no row for unknown tokens.
CREATE OR REPLACE FUNCTION sys.guest_resolve(p_guest_hash bytea)
RETURNS TABLE (tenant_id uuid, branch_id uuid, session_id uuid, guest_id uuid, table_id uuid, session_status text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    UPDATE core.session_guests g SET last_seen_at = now()
      FROM core.table_sessions s
     WHERE g.token_hash = p_guest_hash AND s.id = g.session_id
       AND (s.status <> 'closed' OR s.closed_at > now() - interval '2 hours')   -- read-only grace after closing
    RETURNING s.tenant_id, s.branch_id, s.id, g.id, s.table_id, s.status;
END $$;

-- -----------------------------------------------------------------------------
-- Outbox dispatcher (called by the API's dispatcher loop in one transaction).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.outbox_claim(p_limit int)
RETURNS TABLE (id bigint, tenant_id uuid, branch_id uuid, session_id uuid, topic text, payload jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.outbox_events e SET attempts = e.attempts + 1
     WHERE e.id IN (SELECT o.id FROM core.outbox_events o WHERE o.published_at IS NULL AND o.attempts < 10
                    ORDER BY o.id LIMIT least(greatest(p_limit, 1), 500) FOR UPDATE SKIP LOCKED)
    RETURNING e.id, e.tenant_id, e.branch_id, e.session_id, e.topic, e.payload
$$;

CREATE OR REPLACE FUNCTION sys.outbox_mark(p_ids bigint[])
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.outbox_events SET published_at = now() WHERE id = ANY (p_ids)
$$;

CREATE OR REPLACE FUNCTION sys.outbox_purge()
RETURNS int
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    WITH d AS (DELETE FROM core.outbox_events WHERE published_at < now() - interval '3 days' RETURNING 1)
    SELECT count(*)::int FROM d
$$;

COMMIT;
