-- =============================================================================
-- sys.* guest entry points (pre-tenant): resolve a QR, join a table session,
-- resolve a guest token into a context. Owned by dinecore_owner.
-- Every query is scoped explicitly by token; nothing is returned that a
-- person standing at the table could not already see.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Signature changed (V034: the phone's location): recreate.
DROP FUNCTION IF EXISTS sys.guest_join(text, bytea);

-- -----------------------------------------------------------------------------
-- Ordering only at the restaurant (V034).
-- -----------------------------------------------------------------------------
-- Great-circle distance in metres.
CREATE OR REPLACE FUNCTION core.distance_m(p_lat1 numeric, p_lng1 numeric, p_lat2 numeric, p_lng2 numeric)
RETURNS numeric
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT (2 * 6371008.8 * asin(least(1, sqrt(
               power(sin(radians((p_lat2 - p_lat1)::float8) / 2), 2)
             + cos(radians(p_lat1::float8)) * cos(radians(p_lat2::float8)) * power(sin(radians((p_lng2 - p_lng1)::float8) / 2), 2)))))::numeric
$$;

-- Where is this phone, for this branch? NULL when the branch does not check.
--   inside:  within the radius (plus the phone's own margin of error, up to 150 m)
--   outside: clearly somewhere else
--   unknown: no position, or one too vague to tell (worse than 1 km: a network guess)
CREATE OR REPLACE FUNCTION core.location_check(p_b core.branches, p_lat numeric, p_lng numeric, p_accuracy numeric)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN p_b.geo_mode = 'off' THEN NULL
        WHEN p_lat IS NULL OR p_lng IS NULL OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180 THEN 'unknown'
        WHEN p_accuracy IS NULL OR p_accuracy < 0 OR p_accuracy > 1000 THEN 'unknown'
        WHEN core.distance_m(p_b.geo_lat, p_b.geo_lng, p_lat, p_lng) <= p_b.geo_radius_m + least(p_accuracy, 150) THEN 'inside'
        ELSE 'outside'
    END
$$;
REVOKE ALL ON FUNCTION core.location_check(core.branches, numeric, numeric, numeric) FROM PUBLIC;

-- The refusal for a phone that is clearly elsewhere.
CREATE OR REPLACE FUNCTION core.raise_not_here(p_b core.branches, p_lat numeric, p_lng numeric)
RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_km numeric := round(core.distance_m(p_b.geo_lat, p_b.geo_lng, p_lat, p_lng) / 1000, 1);
BEGIN
    RAISE EXCEPTION 'Ordering works only at the restaurant. Your phone seems to be about % km away.', v_km
          USING ERRCODE = 'DC403', HINT = 'not_at_restaurant';
END $$;
REVOKE ALL ON FUNCTION core.raise_not_here(core.branches, numeric, numeric) FROM PUBLIC;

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
        'theme', v_tn.settings->>'theme',
        'branchName', v_b.name, 'tableLabel', v_t.label,
        -- off | confirm | strict: whether the app should ask for the phone's location first
        'locationCheck', v_b.geo_mode,
        'unavailableReason', sys._accepting(v_tn, v_b, v_t));
END $$;

-- Join (or open) the table's session. Returns the session id and tenant id.
-- With the branch's location check on, the phone's position decides first (V034):
-- away => refused before anything opens; unknown => refused (strict) or its orders
-- wait for a waiter (confirm). Only "inside" / "unknown" is kept, never the position.
CREATE OR REPLACE FUNCTION sys.guest_join(p_token text, p_guest_hash bytea,
                                          p_lat numeric DEFAULT NULL, p_lng numeric DEFAULT NULL, p_accuracy numeric DEFAULT NULL)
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
    v_where   text;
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

    v_where := core.location_check(v_b, p_lat, p_lng, p_accuracy);
    IF v_where = 'outside' THEN
        PERFORM core.raise_not_here(v_b, p_lat, p_lng);
    END IF;
    IF v_where = 'unknown' AND v_b.geo_mode = 'strict' THEN
        RAISE EXCEPTION 'Please allow this page to see your location, so we can check you are at the restaurant.'
              USING ERRCODE = 'DC403', HINT = 'location_needed';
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
    INSERT INTO core.session_guests (tenant_id, session_id, token_hash, location, location_at)
    VALUES (v_t.tenant_id, v_session, p_guest_hash, v_where, CASE WHEN v_where IS NOT NULL THEN now() END);

    IF v_new THEN
        INSERT INTO core.outbox_events (tenant_id, branch_id, session_id, topic, payload)
        VALUES (v_t.tenant_id, v_t.branch_id, v_session, 'table.session.opened',
                jsonb_build_object('sessionId', v_session, 'tableId', v_t.id, 'tableLabel', v_t.label));
    END IF;
    RETURN jsonb_build_object('sessionId', v_session,
                              'tableLabel', (SELECT t.label FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
                                              WHERE s.id = v_session),
                              'location', v_where);
END $$;

-- A joined phone shares its location later ("order without waiting for a waiter").
CREATE OR REPLACE FUNCTION sys.guest_locate(p_guest_hash bytea, p_lat numeric, p_lng numeric, p_accuracy numeric)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_g     core.session_guests%ROWTYPE;
    v_b     core.branches%ROWTYPE;
    v_where text;
BEGIN
    SELECT g.* INTO v_g FROM core.session_guests g JOIN core.table_sessions s ON s.id = g.session_id
     WHERE g.token_hash = p_guest_hash AND s.status <> 'closed';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Your table session has ended. Please scan the QR code again.' USING ERRCODE = 'DC401', HINT = 'session_invalid';
    END IF;
    SELECT b.* INTO v_b FROM core.branches b JOIN core.table_sessions s ON s.branch_id = b.id WHERE s.id = v_g.session_id;
    v_where := core.location_check(v_b, p_lat, p_lng, p_accuracy);
    IF v_where IS NULL THEN
        RETURN jsonb_build_object('location', NULL);            -- this branch does not check
    END IF;
    IF v_where = 'outside' THEN
        PERFORM core.raise_not_here(v_b, p_lat, p_lng);
    END IF;
    IF v_where = 'unknown' THEN
        RAISE EXCEPTION 'We could not get a precise enough location. Try again near a window, or ask a waiter.'
              USING ERRCODE = 'DC422', HINT = 'location_unavailable';
    END IF;
    UPDATE core.session_guests SET location = 'inside', location_at = now() WHERE id = v_g.id;
    RETURN jsonb_build_object('location', 'inside');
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
    SELECT s.tenant_id, s.branch_id, s.id, g.id, s.table_id, s.status
      FROM core.session_guests g JOIN core.table_sessions s ON s.id = g.session_id
     WHERE g.token_hash = p_guest_hash
       AND (s.status <> 'closed' OR s.closed_at > now() - interval '2 hours');  -- read-only grace after closing
    -- Runs on every guest request: write last_seen_at at most once a minute, not on every read.
    IF FOUND THEN
        UPDATE core.session_guests g SET last_seen_at = now()
         WHERE g.token_hash = p_guest_hash AND g.last_seen_at < now() - interval '1 minute';
    END IF;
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
    -- Housekeeping, called hourly by the outbox dispatcher. Besides published events it removes
    -- dead letters (never delivered after 10 tries) and sign-in rows long past their expiry,
    -- which otherwise grow forever (one refresh-token row per device every ~15 minutes).
    WITH d AS (DELETE FROM core.outbox_events
                WHERE published_at < now() - interval '3 days'
                   OR (published_at IS NULL AND attempts >= 10 AND created_at < now() - interval '7 days') RETURNING 1),
         r AS (DELETE FROM core.refresh_tokens WHERE expires_at < now() - interval '30 days' RETURNING 1),
         p AS (DELETE FROM core.platform_sessions WHERE expires_at < now() - interval '30 days' RETURNING 1),
         t AS (DELETE FROM core.password_reset_tokens WHERE expires_at < now() - interval '7 days' RETURNING 1)
    SELECT ((SELECT count(*) FROM d) + (SELECT count(*) FROM r) + (SELECT count(*) FROM p) + (SELECT count(*) FROM t))::int
$$;

COMMIT;
