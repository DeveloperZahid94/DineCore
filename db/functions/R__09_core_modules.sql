-- =============================================================================
-- Modules (V025): is an optional part of DineCore on for a restaurant?
--   on  = core module, or the tenant's override says so, or (no override) the
--         tenant's plan includes it. Unknown codes count as on.
-- core.has_permission (R__10) refuses permissions owned by a module that is
-- off, so turning a module off closes its screens and functions everywhere.
-- SECURITY DEFINER (owned by dinecore_owner): reads the platform tables that
-- carry no grants, for the given / current tenant only.
-- Runs before R__10. Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION core.tenant_module_on(p_tenant uuid, p_code text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN m.code IS NULL OR m.is_core THEN true
        WHEN t.module_overrides ? p_code THEN (t.module_overrides ->> p_code)::boolean
        WHEN p.id IS NULL THEN true
        ELSE p_code = ANY (p.modules)
    END
    FROM (SELECT 1) one
    LEFT JOIN core.app_modules m ON m.code = p_code
    LEFT JOIN core.tenants t ON t.id = p_tenant
    LEFT JOIN core.subscription_plans p ON p.id = t.plan_id
$$;

-- ---- how long a plan lasts -------------------------------------------------
-- A paid plan keeps working for 7 days after the paid period, so one late
-- payment does not stop a busy restaurant. The free trial has no extra days.
CREATE OR REPLACE FUNCTION core.plan_is_paid(p_plan uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce((SELECT price_monthly > 0 OR price_yearly > 0 FROM core.subscription_plans WHERE id = p_plan), false) $$;

-- ok | ending (7 days or less) | grace (paid period over, still working) | ended (no new orders)
CREATE OR REPLACE FUNCTION core.plan_state(t core.tenants) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN t.plan_expires_at IS NULL OR t.plan_expires_at > now() + interval '7 days' THEN 'ok'
                WHEN t.plan_expires_at > now() THEN 'ending'
                WHEN core.plan_is_paid(t.plan_id) AND t.plan_expires_at > now() - interval '7 days' THEN 'grace'
                ELSE 'ended' END
$$;

-- Paused by the platform, alone or with everyone (maintenance): V030.
CREATE OR REPLACE FUNCTION core.service_stopped(p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM core.platform_notices WHERE cancelled_at IS NULL AND stops_at <= now() AND (ends_at IS NULL OR ends_at > now())
                      AND (tenant_id IS NULL OR tenant_id = p_tenant))
$$;

-- The current request's tenant.
CREATE OR REPLACE FUNCTION core.module_on(p_code text) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT core.tenant_module_on(core.ctx_tenant_id(), p_code)
$$;

-- Is a permission usable for this tenant (no module that owns it is off)?
CREATE OR REPLACE FUNCTION core.tenant_permission_on(p_tenant uuid, p_permission text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT NOT EXISTS (
        SELECT 1 FROM core.app_modules m
         WHERE p_permission = ANY (m.permissions) AND NOT core.tenant_module_on(p_tenant, m.code))
$$;

-- Raise DC403 (hint module_off) unless the module is on for the current tenant.
CREATE OR REPLACE FUNCTION core.assert_module(p_code text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT core.module_on(p_code) THEN
        RAISE EXCEPTION '% is not part of this restaurant''s plan',
            coalesce((SELECT name FROM core.app_modules WHERE code = p_code), p_code)
            USING ERRCODE = 'DC403', HINT = 'module_off';
    END IF;
END $$;

-- Module codes that are on for a tenant (core ones included).
CREATE OR REPLACE FUNCTION core.tenant_modules(p_tenant uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(array_agg(m.code ORDER BY m.sort_order), '{}')
      FROM core.app_modules m WHERE core.tenant_module_on(p_tenant, m.code)
$$;

COMMIT;
