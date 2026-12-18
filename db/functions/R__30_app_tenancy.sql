-- =============================================================================
-- app.* tenancy functions: current user, restaurant profile, branches.
--
-- PATTERN for every `app` function (copy this for new modules):
--   1. SECURITY DEFINER, owned by dinecore_exec  -> RLS applies (tenant-isolated)
--   2. SET search_path = pg_catalog, pg_temp     -> no search_path hijacking
--   3. core.assert_permission('<module>.<action>') first line
--   4. core.assert_branch(id) for branch-scoped data (404, never 403)
--   5. updates take p_version (optimistic concurrency, DC409 on conflict)
--   6. core.audit(...) for every write
--   7. no DELETE: archive instead
--
-- Repeatable. Runs as dinecore_exec (SET ROLE below).
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Return types changed (operating settings added): recreate.
DROP FUNCTION IF EXISTS app.branch_list(boolean);
DROP FUNCTION IF EXISTS app.branch_get(uuid);
DROP FUNCTION IF EXISTS app.tenant_get();
DROP FUNCTION IF EXISTS app.tenant_update(int, text, text, text, text, text);
DROP FUNCTION IF EXISTS app.tenant_update(int, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS app.tenant_update(int, text, text, text, text, text, text, text);   -- look moved to the platform

-- -----------------------------------------------------------------------------
-- Current user profile
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.me()
RETURNS TABLE (
    id uuid, email text, full_name text, phone text, role_code text, role_name text,
    tenant_id uuid, tenant_name text, tenant_slug text, currency text, brand_color text, logo_url text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT u.id, u.email::text, u.full_name, u.phone, u.role_code, r.name,
           t.id, t.name, t.slug::text, t.currency::text, t.brand_color, t.logo_url
    FROM core.users u
    JOIN core.roles r   ON r.code = u.role_code
    JOIN core.tenants t ON t.id = u.tenant_id
    WHERE u.id = core.require_user() AND u.tenant_id = core.require_tenant()
$$;

-- -----------------------------------------------------------------------------
-- Restaurant (tenant) profile
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS app.tenant_get();
CREATE OR REPLACE FUNCTION app.tenant_get()
RETURNS TABLE (
    id uuid, name text, slug text, status text, currency text, locale text,
    logo_url text, brand_color text, plan_code text, plan_name text,
    plan_expires_at timestamptz, max_branches int, max_tables int, max_staff int, version int, tagline text,
    plan_state text, used_branches int, used_tables int, used_staff int,
    theme text                      -- restaurant theme id (Settings → Restaurant); NULL = the default
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT t.id, t.name, t.slug::text, t.status, t.currency::text, t.locale,
           t.logo_url, t.brand_color, p.code, p.name,
           t.plan_expires_at, p.max_branches, p.max_tables, p.max_staff, t.version, t.settings->>'tagline', core.plan_state(t),
           (SELECT count(*)::int FROM core.branches WHERE archived_at IS NULL),
           (SELECT count(*)::int FROM core.tables WHERE archived_at IS NULL),
           (SELECT count(*)::int FROM core.users WHERE archived_at IS NULL),
           t.settings->>'theme'
    FROM core.tenants t
    JOIN core.subscription_plans p ON p.id = t.plan_id
    WHERE t.id = core.require_tenant()
$$;

-- The restaurant's own profile. Its look (theme and accent colour) is chosen by the
-- platform (plat.tenant_theme_set, R__70), not here.
CREATE OR REPLACE FUNCTION app.tenant_update(
    p_version     int,
    p_name        text,
    p_currency    text,
    p_locale      text,
    p_logo_url    text,
    p_tagline     text DEFAULT NULL
)
RETURNS int                         -- new version
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_version int;
BEGIN
    PERFORM core.assert_permission('tenant.manage');

    UPDATE core.tenants
       SET name = trim(p_name), currency = upper(p_currency), locale = p_locale, logo_url = p_logo_url,
           settings = settings || jsonb_build_object('tagline', nullif(trim(p_tagline), ''))
     WHERE id = core.ctx_tenant_id() AND version = p_version
    RETURNING version INTO v_version;

    IF v_version IS NULL THEN
        RAISE EXCEPTION 'The restaurant was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;

    PERFORM core.audit('tenant.updated', 'tenant', core.ctx_tenant_id(),
                       jsonb_build_object('name', p_name, 'currency', p_currency));
    RETURN v_version;
END $$;

-- -----------------------------------------------------------------------------
-- Branches
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.branch_list(p_include_archived boolean DEFAULT false)
RETURNS TABLE (
    id uuid, name text, phone text, address_line text, city text, country text,
    timezone text, tax_inclusive boolean, is_active boolean, archived_at timestamptz,
    created_at timestamptz, version int,
    tax_rate numeric, service_charge_rate numeric, require_order_confirmation boolean, receipt_footer text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('branch.read');
    RETURN QUERY
    SELECT b.id, b.name, b.phone, b.address_line, b.city, b.country::text,
           b.timezone, b.tax_inclusive, b.is_active, b.archived_at, b.created_at, b.version,
           b.tax_rate, b.service_charge_rate, b.require_order_confirmation, b.receipt_footer
    FROM core.branches b
    WHERE (p_include_archived OR b.archived_at IS NULL)
      AND (core.has_permission('branch.all')
           OR EXISTS (SELECT 1 FROM core.user_branch_assignments a
                      WHERE a.user_id = core.ctx_user_id() AND a.branch_id = b.id))
    ORDER BY b.name;
END $$;

CREATE OR REPLACE FUNCTION app.branch_get(p_id uuid)
RETURNS TABLE (
    id uuid, name text, phone text, address_line text, city text, country text,
    timezone text, tax_inclusive boolean, opening_hours jsonb, is_active boolean,
    archived_at timestamptz, created_at timestamptz, updated_at timestamptz, version int,
    tax_rate numeric, service_charge_rate numeric, require_order_confirmation boolean, receipt_footer text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('branch.read');
    PERFORM core.assert_branch(p_id);
    RETURN QUERY
    SELECT b.id, b.name, b.phone, b.address_line, b.city, b.country::text,
           b.timezone, b.tax_inclusive, b.opening_hours, b.is_active,
           b.archived_at, b.created_at, b.updated_at, b.version,
           b.tax_rate, b.service_charge_rate, b.require_order_confirmation, b.receipt_footer
    FROM core.branches b WHERE b.id = p_id;
END $$;

CREATE OR REPLACE FUNCTION app.branch_create(
    p_name          text,
    p_timezone      text,
    p_phone         text    DEFAULT NULL,
    p_address_line  text    DEFAULT NULL,
    p_city          text    DEFAULT NULL,
    p_country       text    DEFAULT NULL,
    p_tax_inclusive boolean DEFAULT false,
    p_opening_hours jsonb   DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_id    uuid;
    v_limit int;
    v_count int;
BEGIN
    PERFORM core.assert_permission('branch.manage');

    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
        RAISE EXCEPTION 'Unknown timezone %', p_timezone USING ERRCODE = 'DC400', HINT = 'timezone';
    END IF;

    -- Plan limit (lock the tenant row so concurrent creates cannot exceed it).
    SELECT p.max_branches INTO v_limit
      FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
     WHERE t.id = core.ctx_tenant_id()
       FOR UPDATE OF t;
    SELECT count(*) INTO v_count FROM core.branches WHERE archived_at IS NULL;
    IF v_count >= v_limit THEN
        RAISE EXCEPTION 'Your plan allows % branch(es). Upgrade to add more.', v_limit
              USING ERRCODE = 'DC422', HINT = 'plan_limit';
    END IF;

    BEGIN
        INSERT INTO core.branches (tenant_id, name, timezone, phone, address_line, city, country, tax_inclusive, opening_hours)
        VALUES (core.ctx_tenant_id(), trim(p_name), p_timezone, p_phone, p_address_line, p_city,
                upper(p_country), p_tax_inclusive, coalesce(p_opening_hours, '{}'::jsonb))
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A branch named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;

    -- The creator can always work in the branch they created.
    INSERT INTO core.user_branch_assignments (tenant_id, user_id, branch_id)
    VALUES (core.ctx_tenant_id(), core.ctx_user_id(), v_id)
    ON CONFLICT DO NOTHING;

    PERFORM core.audit('branch.created', 'branch', v_id, jsonb_build_object('name', p_name), v_id);
    RETURN v_id;
END $$;

-- Full replace of editable fields (PUT semantics) with optimistic concurrency.
CREATE OR REPLACE FUNCTION app.branch_update(
    p_id            uuid,
    p_version       int,
    p_name          text,
    p_timezone      text,
    p_phone         text,
    p_address_line  text,
    p_city          text,
    p_country       text,
    p_tax_inclusive boolean,
    p_opening_hours jsonb,
    p_is_active     boolean
)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_version int;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_id);

    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
        RAISE EXCEPTION 'Unknown timezone %', p_timezone USING ERRCODE = 'DC400', HINT = 'timezone';
    END IF;

    BEGIN
        UPDATE core.branches
           SET name = trim(p_name), timezone = p_timezone, phone = p_phone,
               address_line = p_address_line, city = p_city, country = upper(p_country),
               tax_inclusive = p_tax_inclusive, opening_hours = coalesce(p_opening_hours, opening_hours),
               is_active = p_is_active
         WHERE id = p_id AND version = p_version
        RETURNING version INTO v_version;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A branch named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;

    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This branch was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;

    PERFORM core.audit('branch.updated', 'branch', p_id, jsonb_build_object('name', p_name), p_id);
    RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION app.branch_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_remaining int;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_id);

    SELECT count(*) INTO v_remaining FROM core.branches WHERE archived_at IS NULL AND id <> p_id;
    IF v_remaining = 0 THEN
        RAISE EXCEPTION 'A restaurant must keep at least one branch' USING ERRCODE = 'DC422', HINT = 'last_branch';
    END IF;

    UPDATE core.branches SET archived_at = now(), is_active = false
     WHERE id = p_id AND version = p_version AND archived_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This branch was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;

    PERFORM core.audit('branch.archived', 'branch', p_id, '{}'::jsonb, p_id);
END $$;

-- Billing & service settings for a branch.
CREATE OR REPLACE FUNCTION app.branch_settings_update(
    p_id                         uuid,
    p_version                    int,
    p_tax_rate                   numeric,
    p_service_charge_rate        numeric,
    p_tax_inclusive              boolean,
    p_require_order_confirmation boolean,
    p_receipt_footer             text
)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_version int;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_id);
    UPDATE core.branches
       -- Tax fields are legacy (taxes are restaurant-wide since V008): NULL keeps the stored value.
       SET tax_rate = coalesce(p_tax_rate, tax_rate), service_charge_rate = coalesce(p_service_charge_rate, service_charge_rate),
           tax_inclusive = coalesce(p_tax_inclusive, tax_inclusive),
           require_order_confirmation = p_require_order_confirmation, receipt_footer = nullif(trim(p_receipt_footer), '')
     WHERE id = p_id AND version = p_version
    RETURNING version INTO v_version;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This branch was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('branch.settings_updated', 'branch', p_id,
        jsonb_build_object('taxRate', p_tax_rate, 'serviceChargeRate', p_service_charge_rate,
                           'taxInclusive', p_tax_inclusive, 'requireConfirmation', p_require_order_confirmation), p_id);
    RETURN v_version;
END $$;

-- -----------------------------------------------------------------------------
-- Sign-in rules (V033), kept in tenants.settings:
--   idleMinutes  sign out a screen after this many minutes without use (NULL = never)
--   oneDevice    one device at a time per person (default on)
-- Apps pick up a change at their next token refresh (within 15 minutes).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.security_settings_get()
RETURNS TABLE (idle_minutes int, one_device boolean, version int)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    RETURN QUERY
    SELECT core.idle_minutes(t.settings), core.one_device(t.settings), t.version
    FROM core.tenants t
    WHERE t.id = core.require_tenant();
END $$;

CREATE OR REPLACE FUNCTION app.security_settings_update(p_version int, p_idle_minutes int, p_one_device boolean)
RETURNS int                         -- new version
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_version int;
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    IF p_idle_minutes IS NOT NULL AND p_idle_minutes NOT BETWEEN 2 AND 720 THEN
        RAISE EXCEPTION 'Choose between 2 minutes and 12 hours, or never' USING ERRCODE = 'DC400';
    END IF;
    IF p_one_device IS NULL THEN
        RAISE EXCEPTION 'Say whether one device at a time applies' USING ERRCODE = 'DC400';
    END IF;

    UPDATE core.tenants
       SET settings = (settings - 'idleMinutes')
                      || jsonb_build_object('oneDevice', p_one_device)
                      || CASE WHEN p_idle_minutes IS NULL THEN '{}'::jsonb
                              ELSE jsonb_build_object('idleMinutes', p_idle_minutes) END
     WHERE id = core.require_tenant() AND version = p_version
    RETURNING version INTO v_version;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'The restaurant was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;

    PERFORM core.audit('tenant.security_updated', 'tenant', core.ctx_tenant_id(),
                       jsonb_build_object('idleMinutes', p_idle_minutes, 'oneDevice', p_one_device));
    RETURN v_version;
END $$;

-- -----------------------------------------------------------------------------
-- Ordering only at the restaurant (V034), per branch: where the branch is, how far
-- counts as "here", and what happens to a phone that cannot share its location.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.branch_location_get(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_b core.branches%ROWTYPE;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_branch_id);
    SELECT * INTO v_b FROM core.branches WHERE id = p_branch_id;
    RETURN jsonb_build_object('mode', v_b.geo_mode, 'lat', v_b.geo_lat, 'lng', v_b.geo_lng,
                              'radiusM', v_b.geo_radius_m, 'version', v_b.version);
END $$;

CREATE OR REPLACE FUNCTION app.branch_location_save(p_branch_id uuid, p_version int, p_mode text,
                                                    p_lat numeric, p_lng numeric, p_radius_m int)
RETURNS int                         -- new version
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_version int;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_branch_id);
    IF p_mode NOT IN ('off', 'confirm', 'strict') THEN
        RAISE EXCEPTION 'Unknown setting' USING ERRCODE = 'DC400', HINT = 'mode';
    END IF;
    IF p_mode <> 'off' AND (p_lat IS NULL OR p_lng IS NULL) THEN
        RAISE EXCEPTION 'Set the restaurant''s location first' USING ERRCODE = 'DC400', HINT = 'location_missing';
    END IF;
    IF (p_lat IS NULL) <> (p_lng IS NULL) OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
       OR (p_lat = 0 AND p_lng = 0) THEN
        RAISE EXCEPTION 'That location is not valid' USING ERRCODE = 'DC400', HINT = 'location_invalid';
    END IF;
    IF p_radius_m IS NULL OR p_radius_m NOT BETWEEN 30 AND 2000 THEN
        RAISE EXCEPTION 'Choose a distance between 30 m and 2 km' USING ERRCODE = 'DC400', HINT = 'radius';
    END IF;

    UPDATE core.branches
       SET geo_mode = p_mode, geo_lat = round(p_lat, 6), geo_lng = round(p_lng, 6), geo_radius_m = p_radius_m
     WHERE id = p_branch_id AND version = p_version
    RETURNING version INTO v_version;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This branch was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('branch.location_updated', 'branch', p_branch_id,
                       jsonb_build_object('mode', p_mode, 'radiusM', p_radius_m), p_branch_id);
    RETURN v_version;
END $$;

COMMIT;
