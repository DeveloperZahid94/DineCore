-- =============================================================================
-- app.my_modules: which optional parts of DineCore this restaurant has (V025),
-- so the staff app can hide what the plan does not include. Enforcement is in
-- the database (core.has_permission / core.assert_module), not in this list.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app.my_modules()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant();
    RETURN to_jsonb(core.tenant_modules(core.ctx_tenant_id()));
END $$;

COMMIT;
