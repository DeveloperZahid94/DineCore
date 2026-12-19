-- =============================================================================
-- Platform realm: sys.platform_* (login/session) and plat.* (tenant admin).
-- Owned by dinecore_owner: these see every tenant, so every plat.* function
-- starts with plat._require_admin(), which validates the platform context.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Return types changed (session_id added, V036): recreate.
DROP FUNCTION IF EXISTS sys.platform_login_complete(uuid, boolean, bytea, timestamptz, inet);
DROP FUNCTION IF EXISTS sys.platform_rotate(bytea, bytea, timestamptz);
DROP FUNCTION IF EXISTS sys.platform_logout(bytea);

CREATE OR REPLACE FUNCTION sys.platform_login_lookup(p_email text)
RETURNS TABLE (admin_id uuid, password_hash text, mfa_secret_enc text, status text, locked_until timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT id, password_hash, mfa_secret_enc, status, locked_until
    FROM core.platform_admins WHERE email = lower(trim(p_email))
$$;

-- p_success = password verified by the API.
CREATE OR REPLACE FUNCTION sys.platform_login_complete(
    p_admin_id uuid, p_success boolean, p_token_hash bytea, p_expires_at timestamptz, p_ip inet
)
RETURNS TABLE (admin_id uuid, email text, full_name text, session_id uuid)   -- session_id: the sign-in (token family)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_a core.platform_admins%ROWTYPE; v_family uuid;
BEGIN
    SELECT * INTO v_a FROM core.platform_admins WHERE id = p_admin_id FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT p_success THEN
        UPDATE core.platform_admins
           SET failed_login_count = failed_login_count + 1,
               locked_until = CASE WHEN failed_login_count + 1 >= 5 THEN now() + interval '30 minutes' ELSE locked_until END
         WHERE id = p_admin_id;
        INSERT INTO core.audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip)
        VALUES ('platform_admin', p_admin_id, 'platform.login_failed', 'platform_admin', p_admin_id, p_ip);
        RETURN;
    END IF;
    IF v_a.status <> 'active' OR (v_a.locked_until IS NOT NULL AND v_a.locked_until > now()) THEN RETURN; END IF;
    UPDATE core.platform_admins SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = p_admin_id;
    INSERT INTO core.platform_sessions (admin_id, token_hash, expires_at, ip) VALUES (p_admin_id, p_token_hash, p_expires_at, p_ip)
    RETURNING family_id INTO v_family;
    INSERT INTO core.audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip)
    VALUES ('platform_admin', p_admin_id, 'platform.login', 'platform_admin', p_admin_id, p_ip);
    RETURN QUERY SELECT v_a.id, v_a.email, v_a.full_name, v_family;
END $$;

-- Rotation; a replayed token (already rotated, its sign-in still open) revokes ALL of that admin's sessions.
CREATE OR REPLACE FUNCTION sys.platform_rotate(p_old_hash bytea, p_new_hash bytea, p_expires_at timestamptz)
RETURNS TABLE (admin_id uuid, email text, full_name text, session_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_s core.platform_sessions%ROWTYPE; v_a core.platform_admins%ROWTYPE;
BEGIN
    SELECT * INTO v_s FROM core.platform_sessions WHERE token_hash = p_old_hash FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_s.revoked_at IS NOT NULL THEN
        -- An old token of a sign-in that is still open: someone else has a copy. End every session.
        -- (A token of a sign-in that was signed out is simply refused.)
        IF EXISTS (SELECT 1 FROM core.platform_sessions WHERE family_id = v_s.family_id AND revoked_at IS NULL) THEN
            UPDATE core.platform_sessions SET revoked_at = now() WHERE admin_id = v_s.admin_id AND revoked_at IS NULL;
        END IF;
        RETURN;
    END IF;
    IF v_s.expires_at <= now() THEN RETURN; END IF;
    SELECT * INTO v_a FROM core.platform_admins WHERE id = v_s.admin_id AND status = 'active';
    IF NOT FOUND THEN RETURN; END IF;
    UPDATE core.platform_sessions SET revoked_at = now() WHERE id = v_s.id;
    -- Same sign-in (family): access tokens issued before this refresh stay valid until they expire.
    INSERT INTO core.platform_sessions (admin_id, family_id, token_hash, expires_at, ip) VALUES (v_a.id, v_s.family_id, p_new_hash, p_expires_at, v_s.ip);
    RETURN QUERY SELECT v_a.id, v_a.email, v_a.full_name, v_s.family_id;
END $$;

-- Sign out: the whole sign-in ends, so its access tokens stop working at once (sys.platform_session_state).
CREATE OR REPLACE FUNCTION sys.platform_logout(p_token_hash bytea)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.platform_sessions SET revoked_at = now()
     WHERE revoked_at IS NULL
       AND family_id = (SELECT family_id FROM core.platform_sessions WHERE token_hash = p_token_hash)
$$;

-- Checked by the API on every platform request: is the sign-in behind this token still open?
CREATE OR REPLACE FUNCTION sys.platform_session_state(p_session_id uuid)
RETURNS text                        -- active | ended
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM core.platform_sessions s JOIN core.platform_admins a ON a.id = s.admin_id
         WHERE s.family_id = p_session_id AND s.revoked_at IS NULL AND s.expires_at > now() AND a.status = 'active')
    THEN 'active' ELSE 'ended' END
$$;

-- -----------------------------------------------------------------------------
-- plat.* — require a valid, active platform admin in context.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION plat._require_admin() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v uuid := core.ctx_platform_admin_id();
BEGIN
    IF v IS NULL OR NOT EXISTS (SELECT 1 FROM core.platform_admins WHERE id = v AND status = 'active') THEN
        RAISE EXCEPTION 'Platform authentication required' USING ERRCODE = 'DC401';
    END IF;
    RETURN v;
END $$;
REVOKE EXECUTE ON FUNCTION plat._require_admin() FROM dinecore_app;

-- The signed-in admin's own password hash; the API verifies the current password with it.
CREATE OR REPLACE FUNCTION plat.admin_password_hash() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT password_hash FROM core.platform_admins WHERE id = plat._require_admin()
$$;

-- Own password only. Ends all of this admin's sessions and opens a new one.
CREATE OR REPLACE FUNCTION plat.admin_change_password(p_password_hash text, p_token_hash bytea, p_expires_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid := plat._require_admin(); v_a core.platform_admins%ROWTYPE; v_family uuid;
BEGIN
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;
    UPDATE core.platform_admins
       SET password_hash = p_password_hash, failed_login_count = 0, locked_until = NULL
     WHERE id = v_id RETURNING * INTO v_a;
    UPDATE core.platform_sessions SET revoked_at = now() WHERE admin_id = v_id AND revoked_at IS NULL;
    INSERT INTO core.platform_sessions (admin_id, token_hash, expires_at, ip) VALUES (v_id, p_token_hash, p_expires_at, core.ctx_ip())
    RETURNING family_id INTO v_family;
    INSERT INTO core.audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip, request_id)
    VALUES ('platform_admin', v_id, 'platform.password_changed', 'platform_admin', v_id, core.ctx_ip(), core.ctx_request_id());
    RETURN jsonb_build_object('admin_id', v_a.id, 'email', v_a.email, 'full_name', v_a.full_name, 'session_id', v_family);
END $$;

CREATE OR REPLACE FUNCTION plat._audit(p_action text, p_tenant uuid, p_data jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, data, ip, request_id)
    VALUES (p_tenant, 'platform_admin', core.ctx_platform_admin_id(), p_action, 'tenant', p_tenant, p_data,
            core.ctx_ip(), core.ctx_request_id())
$$;
REVOKE EXECUTE ON FUNCTION plat._audit(text, uuid, jsonb) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat._audit_entity(p_action text, p_tenant uuid, p_entity_type text, p_entity_id uuid, p_data jsonb)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, data, ip, request_id)
    VALUES (p_tenant, 'platform_admin', core.ctx_platform_admin_id(), p_action, p_entity_type, p_entity_id, p_data,
            core.ctx_ip(), core.ctx_request_id())
$$;
REVOKE EXECUTE ON FUNCTION plat._audit_entity(text, uuid, text, uuid, jsonb) FROM dinecore_app;

-- Money totals per currency for a set of invoices (plans may be priced in different currencies).
CREATE OR REPLACE FUNCTION plat._money_by_currency(p_rows jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('currency', c, 'amount', a::text) ORDER BY c), '[]')
    FROM (SELECT r->>'currency' AS c, sum((r->>'amount')::numeric) AS a
          FROM jsonb_array_elements(p_rows) r GROUP BY 1) x
$$;
REVOKE EXECUTE ON FUNCTION plat._money_by_currency(jsonb) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.overview()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_open jsonb; v_overdue jsonb; v_soon jsonb; v_paid jsonb; v_mrr jsonb;
BEGIN
    PERFORM plat._require_admin();
    SELECT coalesce(jsonb_agg(jsonb_build_object('currency', currency, 'amount', amount)), '[]') INTO v_open
      FROM core.platform_invoices WHERE status = 'open';
    SELECT coalesce(jsonb_agg(jsonb_build_object('currency', currency, 'amount', amount)), '[]') INTO v_overdue
      FROM core.platform_invoices WHERE status = 'open' AND due_date < current_date;
    SELECT coalesce(jsonb_agg(jsonb_build_object('currency', currency, 'amount', amount)), '[]') INTO v_soon
      FROM core.platform_invoices WHERE status = 'open' AND due_date BETWEEN current_date AND current_date + 7;
    SELECT coalesce(jsonb_agg(jsonb_build_object('currency', currency, 'amount', amount)), '[]') INTO v_paid
      FROM core.platform_invoices WHERE status = 'paid' AND paid_at >= now() - interval '30 days';
    -- Monthly recurring revenue from live paid subscriptions (yearly plans spread over 12 months).
    SELECT coalesce(jsonb_agg(jsonb_build_object('currency', p.currency,
               'amount', CASE t.billing_cycle WHEN 'yearly' THEN round(p.price_yearly / 12, 2) ELSE p.price_monthly END)), '[]')
      INTO v_mrr
      FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
     WHERE t.status <> 'closed' AND t.subscription_status IN ('active', 'past_due');

    RETURN jsonb_build_object(
        'tenants', (SELECT count(*) FROM core.tenants),
        'activeTenants', (SELECT count(*) FROM core.tenants WHERE status = 'active'),
        'suspendedTenants', (SELECT count(*) FROM core.tenants WHERE status = 'suspended'),
        'closedTenants', (SELECT count(*) FROM core.tenants WHERE status = 'closed'),
        'trialingTenants', (SELECT count(*) FROM core.tenants WHERE subscription_status = 'trialing' AND status <> 'closed'),
        'pastDueTenants', (SELECT count(*) FROM core.tenants WHERE subscription_status = 'past_due' AND status <> 'closed'),
        'branches', (SELECT count(*) FROM core.branches WHERE archived_at IS NULL),
        'staff', (SELECT count(*) FROM core.users WHERE archived_at IS NULL),
        'ordersToday', (SELECT count(*) FROM core.orders WHERE placed_at >= date_trunc('day', now())),
        'orders30d', (SELECT count(*) FROM core.orders WHERE placed_at >= now() - interval '30 days'),
        'gmv30d', (SELECT coalesce(sum(total), 0)::text FROM core.bills WHERE status = 'paid' AND paid_at >= now() - interval '30 days'),
        'newTenants30d', (SELECT count(*) FROM core.tenants WHERE created_at >= now() - interval '30 days'),
        'billing', jsonb_build_object(
            'outstanding', plat._money_by_currency(v_open),
            'overdue', plat._money_by_currency(v_overdue),
            'dueSoon', plat._money_by_currency(v_soon),
            'collected30d', plat._money_by_currency(v_paid),
            'mrr', plat._money_by_currency(v_mrr),
            'openInvoices', jsonb_array_length(v_open),
            'overdueInvoices', jsonb_array_length(v_overdue),
            'dueSoonInvoices', jsonb_array_length(v_soon)),
        'plans', coalesce((SELECT jsonb_agg(jsonb_build_object('code', p.code, 'name', p.name,
                                                               'tenants', (SELECT count(*) FROM core.tenants t WHERE t.plan_id = p.id
                                                                           AND t.status <> 'closed'))
                                            ORDER BY p.sort_order, p.price_monthly)
                           FROM core.subscription_plans p), '[]'));
END $$;

-- What a tenant row looks like in lists (shared by tenants_list and tenant_get).
CREATE OR REPLACE FUNCTION plat._tenant_summary(p_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', t.id, 'name', t.name, 'slug', t.slug, 'status', t.status, 'currency', t.currency,
        'planCode', p.code, 'planName', p.name, 'planExpiresAt', t.plan_expires_at, 'createdAt', t.created_at,
        'subscriptionStatus', t.subscription_status, 'billingCycle', t.billing_cycle,
        'cancelAtPeriodEnd', t.cancel_at_period_end,
        'owner', (SELECT jsonb_build_object('name', u.full_name, 'email', u.email) FROM core.users u
                  WHERE u.tenant_id = t.id AND u.role_code = 'owner' AND u.archived_at IS NULL ORDER BY u.created_at LIMIT 1),
        'branches', (SELECT count(*) FROM core.branches b WHERE b.tenant_id = t.id AND b.archived_at IS NULL),
        -- Branch by branch, so the index on (tenant, branch, time) is used.
        'orders30d', (SELECT coalesce(sum(n), 0) FROM core.branches b CROSS JOIN LATERAL (SELECT count(*) AS n FROM core.orders o
                        WHERE o.tenant_id = t.id AND o.branch_id = b.id AND o.placed_at >= now() - interval '30 days') x WHERE b.tenant_id = t.id),
        'lastOrderAt', (SELECT max(at) FROM core.branches b CROSS JOIN LATERAL (SELECT max(o.placed_at) AS at FROM core.orders o
                          WHERE o.tenant_id = t.id AND o.branch_id = b.id) x WHERE b.tenant_id = t.id),
        'openBalance', (SELECT coalesce(sum(i.amount), 0)::text FROM core.platform_invoices i WHERE i.tenant_id = t.id AND i.status = 'open'),
        'balanceCurrency', p.currency,
        'nextDueDate', (SELECT min(i.due_date) FROM core.platform_invoices i WHERE i.tenant_id = t.id AND i.status = 'open'),
        'overdue', EXISTS (SELECT 1 FROM core.platform_invoices i WHERE i.tenant_id = t.id AND i.status = 'open' AND i.due_date < current_date))
    FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
    WHERE t.id = p_id
$$;
REVOKE EXECUTE ON FUNCTION plat._tenant_summary(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.tenants_list(p_search text, p_status text, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN jsonb_build_object(
        'total', (SELECT count(*) FROM core.tenants t
                  WHERE (p_status IS NULL OR t.status = p_status)
                    AND (p_search IS NULL OR t.name ILIKE '%' || p_search || '%' OR t.slug ILIKE '%' || p_search || '%')),
        'items', coalesce((
            SELECT jsonb_agg(plat._tenant_summary(x.id) ORDER BY x.created_at DESC) FROM (
                SELECT t.id, t.created_at FROM core.tenants t
                WHERE (p_status IS NULL OR t.status = p_status)
                  AND (p_search IS NULL OR t.name ILIKE '%' || p_search || '%' OR t.slug ILIKE '%' || p_search || '%')
                ORDER BY t.created_at DESC
                LIMIT least(greatest(coalesce(p_limit, 50), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0)) x), '[]'));
END $$;

CREATE OR REPLACE FUNCTION plat.tenant_get(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN (
        SELECT plat._tenant_summary(t.id) || jsonb_build_object(
            'limits', jsonb_build_object('branches', p.max_branches, 'tables', p.max_tables, 'staff', p.max_staff, 'mediaMb', p.max_media_mb),
            'modules', plat._tenant_modules_doc(t.id),   -- R__72
            'theme', t.settings->>'theme', 'brandColor', t.brand_color,
            -- A delete that was started but not finished (R__84): when, and how it was before.
            'deletion', CASE WHEN t.settings ? 'deletion' THEN jsonb_build_object(
                            'at', t.settings->'deletion'->'at', 'statusBefore', t.settings->'deletion'->'statusBefore') END,
            'usage', jsonb_build_object(
                'branches', (SELECT count(*) FROM core.branches b WHERE b.tenant_id = t.id AND b.archived_at IS NULL),
                'tables', (SELECT count(*) FROM core.tables x WHERE x.tenant_id = t.id AND x.archived_at IS NULL),
                'staff', (SELECT count(*) FROM core.users u WHERE u.tenant_id = t.id AND u.archived_at IS NULL),
                'menuItems', (SELECT count(*) FROM core.menu_items m WHERE m.tenant_id = t.id AND m.archived_at IS NULL),
                'orders30d', (plat._tenant_summary(t.id) -> 'orders30d'),
                'gmv30d', (SELECT coalesce(sum(x.total), 0)::text FROM core.branches r CROSS JOIN LATERAL (SELECT b.total FROM core.bills b
                             WHERE b.tenant_id = t.id AND b.branch_id = r.id AND b.status = 'paid' AND b.paid_at >= now() - interval '30 days') x
                            WHERE r.tenant_id = t.id)),
            'subscription', jsonb_build_object(
                'status', t.subscription_status, 'billingCycle', t.billing_cycle,
                'billingEmail', coalesce(t.billing_email, (SELECT u.email FROM core.users u WHERE u.tenant_id = t.id
                                                           AND u.role_code = 'owner' AND u.archived_at IS NULL ORDER BY u.created_at LIMIT 1)),
                'price', (CASE t.billing_cycle WHEN 'yearly' THEN p.price_yearly ELSE p.price_monthly END)::text,
                'priceCurrency', p.currency,
                'paidThrough', t.plan_expires_at,
                'cancelAtPeriodEnd', t.cancel_at_period_end, 'cancelledAt', t.cancelled_at, 'cancelReason', t.cancel_reason),
            'invoices', coalesce((SELECT jsonb_agg(plat._invoice_doc(i) ORDER BY i.issued_at DESC)
                                  FROM core.platform_invoices i
                                  WHERE i.id IN (SELECT x.id FROM core.platform_invoices x WHERE x.tenant_id = t.id
                                                 ORDER BY x.issued_at DESC LIMIT 24)), '[]'),
            'users', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                   'id', u.id, 'fullName', u.full_name, 'email', u.email, 'role', u.role_code, 'status', u.status,
                                   'lastLoginAt', u.last_login_at, 'mustChangePassword', u.must_change_password,
                                   'passwordExpiresAt', u.password_expires_at,
                                   'locked', u.locked_until IS NOT NULL AND u.locked_until > now())
                                   ORDER BY (u.role_code = 'owner') DESC, u.full_name)
                               FROM core.users u WHERE u.tenant_id = t.id AND u.archived_at IS NULL), '[]'),
            'email', (SELECT jsonb_build_object(
                          'provider', e.provider, 'fromEmail', e.from_email, 'fromName', e.from_name, 'replyTo', e.reply_to,
                          'secretHint', e.secret_hint, 'smtpHost', e.smtp_host, 'smtpPort', e.smtp_port,
                          'smtpSecure', e.smtp_secure, 'smtpUser', e.smtp_user, 'isEnabled', e.is_enabled,
                          'lastTestAt', e.last_test_at, 'lastTestOk', e.last_test_ok, 'lastError', e.last_error,
                          'updatedAt', e.updated_at)
                      FROM core.tenant_email_settings e WHERE e.tenant_id = t.id),
            'branchesList', coalesce((SELECT jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name, 'city', b.city,
                                                                          'timezone', b.timezone, 'isActive', b.is_active))
                                      FROM core.branches b WHERE b.tenant_id = t.id AND b.archived_at IS NULL), '[]'),
            'history', coalesce((SELECT jsonb_agg(jsonb_build_object('action', a.action, 'data', a.data, 'at', a.created_at)
                                                  ORDER BY a.created_at DESC)
                                 FROM (SELECT * FROM core.audit_logs a WHERE a.tenant_id = t.id AND a.actor_type = 'platform_admin'
                                       ORDER BY a.created_at DESC LIMIT 30) a), '[]'))
        FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
        WHERE t.id = p_id);
END $$;

-- A restaurant's look, chosen by the platform (when onboarding it or later): its theme
-- (an id from the apps' list; the CSS lives with them) and, optionally, an accent colour
-- of its own over the theme's. The restaurant itself cannot change either (app.tenant_update).
CREATE OR REPLACE FUNCTION plat.tenant_theme_set(p_id uuid, p_theme text, p_brand_color text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_old jsonb;
BEGIN
    PERFORM plat._require_admin();
    IF p_theme IS NULL OR p_theme !~ '^[a-z]{2,20}$' THEN
        RAISE EXCEPTION 'Choose one of the themes' USING ERRCODE = 'DC400', HINT = 'theme';
    END IF;
    IF p_brand_color IS NOT NULL AND p_brand_color !~ '^#[0-9a-fA-F]{6}$' THEN
        RAISE EXCEPTION 'Use a colour like #ff7a2f' USING ERRCODE = 'DC400', HINT = 'brand_color';
    END IF;
    SELECT jsonb_build_object('theme', settings->>'theme', 'brandColor', brand_color) INTO v_old
      FROM core.tenants WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    UPDATE core.tenants SET settings = settings || jsonb_build_object('theme', p_theme), brand_color = p_brand_color WHERE id = p_id;
    PERFORM plat._audit('platform.tenant_theme', p_id,
        jsonb_build_object('from', v_old, 'to', jsonb_build_object('theme', p_theme, 'brandColor', p_brand_color)));
END $$;

-- Suspend / reactivate / close. Suspended tenants cannot take new orders;
-- staff can still sign in to see their history. Closed tenants cannot sign in.
CREATE OR REPLACE FUNCTION plat.tenant_set_status(p_id uuid, p_status text, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_old text;
BEGIN
    PERFORM plat._require_admin();
    IF p_status NOT IN ('active', 'suspended', 'closed') THEN
        RAISE EXCEPTION 'Invalid status' USING ERRCODE = 'DC400', HINT = 'status';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT status INTO v_old FROM core.tenants WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    UPDATE core.tenants SET status = p_status WHERE id = p_id;
    IF p_status = 'closed' THEN
        -- Closed restaurants cannot sign in: end every open staff session now, and tell the
        -- devices through the outbox (core.end_sessions) so they leave at once.
        PERFORM core.end_sessions(u.id, 'tenant_closed') FROM core.users u WHERE u.tenant_id = p_id;
    END IF;
    PERFORM plat._audit('platform.tenant_status', p_id, jsonb_build_object('from', v_old, 'to', p_status, 'reason', trim(p_reason)));
END $$;

DROP FUNCTION IF EXISTS plat.audit_list(int);
CREATE OR REPLACE FUNCTION plat.audit_list(p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN jsonb_build_object('total', (SELECT count(*) FROM core.audit_logs WHERE actor_type = 'platform_admin'), 'items',
           coalesce((SELECT jsonb_agg(jsonb_build_object('action', a.action, 'tenantId', a.tenant_id, 'tenantName', t.name,
                                                         'data', a.data, 'ip', host(a.ip), 'at', a.created_at,
                                                         'adminEmail', pa.email) ORDER BY a.created_at DESC)
                     FROM (SELECT * FROM core.audit_logs WHERE actor_type = 'platform_admin'
                           ORDER BY created_at DESC, id DESC LIMIT least(greatest(coalesce(p_limit, 15), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0)) a
                     LEFT JOIN core.tenants t ON t.id = a.tenant_id
                     LEFT JOIN core.platform_admins pa ON pa.id = a.actor_id), '[]'));
END $$;

COMMIT;
