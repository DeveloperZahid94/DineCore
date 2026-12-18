-- =============================================================================
-- Messages, pausing a restaurant and maintenance mode (V030).
-- Repeatable. Run as dinecore_owner.
--   plat.notices_overview   messages in force and planned (paged), restaurants
--   plat.notice_create      a message, with an optional moment when service stops
--   plat.notice_end         switch it off now: the message is deleted
-- Messages are not kept once they are over: removing one deletes it, and those that
-- ended by themselves (their end time, or "until paid") are deleted the next time
-- the list is read or a message is written. The audit log keeps the record.
--   sys.notices_active      everything in force now; the API caches it and decides
-- The database enforces a stop itself: core.service_stopped (R__09) is checked
-- whenever a guest joins a table or anyone places an order.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION plat._notice_doc(n core.platform_notices) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', n.id, 'tenantId', n.tenant_id, 'tenantName', (SELECT name FROM core.tenants WHERE id = n.tenant_id),
        'tone', n.tone, 'message', n.message, 'guestMessage', n.guest_message, 'startsAt', n.starts_at, 'stopsAt', n.stops_at,
        'endsAt', n.ends_at, 'untilPaid', n.until_paid, 'cancelledAt', n.cancelled_at, 'createdAt', n.created_at,
        'createdBy', (SELECT email FROM core.platform_admins WHERE id = n.created_by),
        'state', CASE WHEN n.cancelled_at IS NOT NULL OR n.ends_at <= now() THEN 'over'
                      WHEN n.starts_at > now() THEN 'planned'
                      WHEN n.stops_at <= now() THEN 'stopped'
                      ELSE 'showing' END)
$$;
REVOKE EXECUTE ON FUNCTION plat._notice_doc(core.platform_notices) FROM dinecore_app;

-- Deletes messages that are over. cancelled_at only survives from before this rule.
CREATE OR REPLACE FUNCTION plat._notices_purge() RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    DELETE FROM core.platform_notices WHERE cancelled_at IS NOT NULL OR ends_at <= now()
$$;
REVOKE EXECUTE ON FUNCTION plat._notices_purge() FROM PUBLIC, dinecore_app;

CREATE OR REPLACE FUNCTION plat.notices_overview(p_limit int, p_offset int) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    PERFORM plat._notices_purge();
    RETURN jsonb_build_object(
        'total', (SELECT count(*) FROM core.platform_notices),
        -- In force first, then planned.
        'items', (SELECT coalesce(jsonb_agg(d), '[]') FROM (
            SELECT plat._notice_doc(n) AS d FROM core.platform_notices n
             ORDER BY (n.starts_at > now()), n.created_at DESC, n.id DESC
             LIMIT least(greatest(coalesce(p_limit, 15), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0)) x),
        'restaurants', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name) ORDER BY name), '[]')
                          FROM core.tenants WHERE status <> 'closed'));
END $$;

CREATE OR REPLACE FUNCTION plat.notice_create(
    p_tenant_id uuid, p_tone text, p_message text, p_guest_message text,
    p_starts_at timestamptz, p_stops_at timestamptz, p_ends_at timestamptz, p_until_paid boolean
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_admin uuid := plat._require_admin(); v core.platform_notices%ROWTYPE; v_start timestamptz := greatest(coalesce(p_starts_at, now()), now());
BEGIN
    IF p_tenant_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.tenants WHERE id = p_tenant_id) THEN
        RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404';
    END IF;
    IF p_ends_at IS NOT NULL AND p_ends_at <= greatest(v_start, coalesce(p_stops_at, v_start)) THEN
        RAISE EXCEPTION 'The end must be after the start' USING ERRCODE = 'DC400', HINT = 'endsAt';
    END IF;
    -- Only an unpaid invoice can switch the message off again.
    IF p_until_paid AND NOT EXISTS (SELECT 1 FROM core.platform_invoices WHERE tenant_id = p_tenant_id AND status = 'open') THEN
        RAISE EXCEPTION 'This restaurant has no unpaid invoice' USING ERRCODE = 'DC422', HINT = 'no_open_invoice';
    END IF;
    PERFORM plat._notices_purge();
    INSERT INTO core.platform_notices (tenant_id, tone, message, guest_message, starts_at, stops_at, ends_at, until_paid, created_by)
    VALUES (p_tenant_id, p_tone, trim(p_message), nullif(trim(p_guest_message), ''), v_start,
            CASE WHEN p_stops_at IS NOT NULL THEN greatest(p_stops_at, v_start) END, p_ends_at, coalesce(p_until_paid, false), v_admin)
    RETURNING * INTO v;
    PERFORM plat._audit('platform.notice_created', p_tenant_id, jsonb_build_object('id', v.id, 'message', v.message, 'stopsAt', v.stops_at, 'endsAt', v.ends_at));
    RETURN plat._notice_doc(v);
END $$;

CREATE OR REPLACE FUNCTION plat.notice_end(p_id uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.platform_notices%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    DELETE FROM core.platform_notices WHERE id = p_id RETURNING * INTO v;
    IF NOT FOUND THEN RAISE EXCEPTION 'Message not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM plat._audit('platform.notice_ended', v.tenant_id, jsonb_build_object('id', v.id, 'message', v.message));
END $$;

CREATE OR REPLACE FUNCTION sys.notices_active() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'tenantId', tenant_id, 'tone', tone, 'message', message, 'guestMessage', guest_message,
                                                 'stopsAt', stops_at, 'endsAt', ends_at) ORDER BY created_at), '[]')
      FROM core.platform_notices
     WHERE cancelled_at IS NULL AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())
$$;

COMMIT;
