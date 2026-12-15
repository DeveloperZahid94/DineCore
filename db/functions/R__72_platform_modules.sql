-- =============================================================================
-- Platform realm, part 3: modules (V025).
--   plat.modules_list          the catalog, with how many plans include each
--   plat.plan_set_modules      tick / untick a plan's optional modules
--   plat.tenant_set_modules    per-restaurant overrides (force on / off)
--   plat._tenant_modules_doc   what a restaurant has, and why (plan / override)
-- Same rules as R__70: owned by dinecore_owner, every plat.* function starts
-- with plat._require_admin() and writes an audit row for every change.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION plat._module_doc(m core.app_modules)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object('code', m.code, 'name', m.name, 'description', m.description, 'icon', m.icon,
                              'app', m.app, 'menu', to_jsonb(m.menu), 'core', m.is_core, 'sortOrder', m.sort_order)
$$;
REVOKE EXECUTE ON FUNCTION plat._module_doc(core.app_modules) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.modules_list()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN coalesce((SELECT jsonb_agg(plat._module_doc(m) || jsonb_build_object(
                         'plans', (SELECT count(*) FROM core.subscription_plans p WHERE m.is_core OR m.code = ANY (p.modules)))
                         ORDER BY m.sort_order)
                     FROM core.app_modules m), '[]');
END $$;

-- Only optional modules can be ticked; core ones are always included.
CREATE OR REPLACE FUNCTION plat._check_modules(p_codes text[]) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_bad text;
BEGIN
    SELECT c INTO v_bad FROM unnest(coalesce(p_codes, '{}')) c
     WHERE NOT EXISTS (SELECT 1 FROM core.app_modules m WHERE m.code = c AND NOT m.is_core) LIMIT 1;
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'Unknown or core module: %', v_bad USING ERRCODE = 'DC400', HINT = 'modules';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION plat._check_modules(text[]) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.plan_set_modules(p_code text, p_modules text[])
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.subscription_plans%ROWTYPE; v_old text[];
BEGIN
    PERFORM plat._require_admin();
    PERFORM plat._check_modules(p_modules);
    SELECT modules INTO v_old FROM core.subscription_plans WHERE code = p_code FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Plan not found' USING ERRCODE = 'DC404'; END IF;
    UPDATE core.subscription_plans
       SET modules = ARRAY(SELECT m.code FROM core.app_modules m WHERE m.code = ANY (p_modules) ORDER BY m.sort_order),
           updated_at = now()
     WHERE code = p_code
    RETURNING * INTO v;
    PERFORM plat._audit_entity('platform.plan_modules', NULL, 'plan', v.id,
                               jsonb_build_object('code', v.code, 'from', to_jsonb(v_old), 'to', to_jsonb(v.modules)));
    RETURN plat._plan_doc(v);
END $$;

-- A restaurant's modules: each optional one with the plan's answer, the override and the result.
CREATE OR REPLACE FUNCTION plat._tenant_modules_doc(p_tenant uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(jsonb_agg(plat._module_doc(m) || jsonb_build_object(
               'inPlan', m.is_core OR p.id IS NULL OR m.code = ANY (p.modules),
               'override', t.module_overrides -> m.code,
               'on', core.tenant_module_on(t.id, m.code))
               ORDER BY m.sort_order), '[]')
      FROM core.tenants t
      LEFT JOIN core.subscription_plans p ON p.id = t.plan_id
      CROSS JOIN core.app_modules m
     WHERE t.id = p_tenant
$$;
REVOKE EXECUTE ON FUNCTION plat._tenant_modules_doc(uuid) FROM dinecore_app;

-- p_overrides: {"payroll": true, "games": false}; a module left out follows the plan.
CREATE OR REPLACE FUNCTION plat.tenant_set_modules(p_id uuid, p_overrides jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_old jsonb; v_keys text[];
BEGIN
    PERFORM plat._require_admin();
    IF p_overrides IS NULL OR jsonb_typeof(p_overrides) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_each(p_overrides) e WHERE jsonb_typeof(e.value) <> 'boolean') THEN
        RAISE EXCEPTION 'Overrides must be module: true / false' USING ERRCODE = 'DC400', HINT = 'overrides';
    END IF;
    v_keys := ARRAY(SELECT jsonb_object_keys(p_overrides));
    PERFORM plat._check_modules(v_keys);
    SELECT module_overrides INTO v_old FROM core.tenants WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    UPDATE core.tenants SET module_overrides = p_overrides WHERE id = p_id;
    PERFORM plat._audit('platform.tenant_modules', p_id, jsonb_build_object('from', v_old, 'to', p_overrides));
    RETURN plat._tenant_modules_doc(p_id);
END $$;

COMMIT;
