-- =============================================================================
-- core.* helpers used by `app` functions: permission checks, branch scope,
-- audit writing. SECURITY INVOKER: they run with the caller's rights
-- (dinecore_exec), so RLS still applies inside them.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- The menu pages a person can be given (V038, core.users.pages), and what each one
-- needs. Pages only narrow the role: a permission counts when the role has it AND
-- (pages is NULL, or it is always kept, or a chosen page needs it). Pages that share
-- a permission (Dashboard, Bills and Reports all read the figures) share it here
-- too; the app's menu hides the pages that were not chosen.
-- Keep in step with STAFF_PAGES in libs/shared/contracts.
CREATE OR REPLACE FUNCTION core.page_allows(p_pages text[], p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_pages IS NULL
        -- Always kept: which branches they work at, reading the menu, the AI helpers.
        OR p_code IN ('branch.read', 'branch.all', 'menu.read', 'ai.use')
        OR EXISTS (
            SELECT 1 FROM (VALUES
                ('dashboard', ARRAY['report.read']),
                ('orders',    ARRAY['order.read', 'order.manage', 'order.cancel', 'table.read', 'service.operate']),
                ('kitchen',   ARRAY['kitchen.operate', 'order.read']),
                ('floor',     ARRAY['service.operate', 'service.assign', 'table.read', 'table.move', 'reservation.manage',
                                    'order.read', 'order.manage', 'order.cancel', 'staff.read']),
                ('cashier',   ARRAY['payment.record', 'payment.reverse', 'bill.manage', 'order.read', 'table.read']),
                ('bills',     ARRAY['payment.record', 'payment.reverse', 'bill.manage', 'report.read']),
                ('expenses',  ARRAY['expense.read', 'expense.manage']),
                ('menu',      ARRAY['menu.manage', 'kitchen.manage']),
                ('tables',    ARRAY['table.read', 'table.manage', 'table.move']),
                ('staff',     ARRAY['staff.read', 'staff.manage', 'service.assign']),
                ('payroll',   ARRAY['payroll.manage', 'staff.read', 'expense.read']),
                ('settings',  ARRAY['tenant.manage', 'branch.manage', 'kitchen.manage']),
                ('reports',   ARRAY['report.read', 'expense.read']),
                ('audit',     ARRAY['audit.read'])
            ) m(page, perms)
            WHERE m.page = ANY (p_pages) AND p_code = ANY (m.perms))
$$;

-- Does the current user hold a permission (and is its module on)?
CREATE OR REPLACE FUNCTION core.has_permission(p_code text) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM core.users u
        JOIN core.role_permissions rp ON rp.role_code = u.role_code
        WHERE u.id = core.ctx_user_id()
          AND u.tenant_id = core.ctx_tenant_id()
          AND u.status = 'active'
          AND u.archived_at IS NULL
          AND rp.permission_code = p_code
          -- ...narrowed to the pages chosen for them (V038).
          AND core.page_allows(u.pages, p_code)
    )
    -- ...and the module that owns it (if any) is on for this restaurant (R__09).
    AND core.tenant_permission_on(core.ctx_tenant_id(), p_code)
$$;

-- Raise DC403 unless the current user holds the permission.
-- Also verifies that a tenant and user context exists (DC401 otherwise).
CREATE OR REPLACE FUNCTION core.assert_permission(p_code text) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant();
    PERFORM core.require_user();
    IF NOT core.has_permission(p_code) THEN
        RAISE EXCEPTION 'Missing permission %', p_code USING ERRCODE = 'DC403';
    END IF;
END $$;

-- Can the current user work in this branch?
CREATE OR REPLACE FUNCTION core.can_access_branch(p_branch_id uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM core.branches b
        WHERE b.id = p_branch_id
          AND b.tenant_id = core.ctx_tenant_id()
          AND b.archived_at IS NULL
    )
    AND (
        core.has_permission('branch.all')
        OR EXISTS (
            SELECT 1 FROM core.user_branch_assignments a
            WHERE a.user_id = core.ctx_user_id() AND a.branch_id = p_branch_id
        )
    )
$$;

-- Raise DC404 (not 403: do not reveal that the branch exists) unless accessible.
CREATE OR REPLACE FUNCTION core.assert_branch(p_branch_id uuid) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_branch_id IS NULL OR NOT core.can_access_branch(p_branch_id) THEN
        RAISE EXCEPTION 'Branch not found' USING ERRCODE = 'DC404';
    END IF;
END $$;

-- Append an audit record using the current request context.
CREATE OR REPLACE FUNCTION core.audit(
    p_action      text,
    p_entity_type text,
    p_entity_id   uuid,
    p_data        jsonb DEFAULT '{}'::jsonb,
    p_branch_id   uuid  DEFAULT NULL
) RETURNS void
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.audit_logs (tenant_id, branch_id, actor_type, actor_id, action, entity_type, entity_id, data, ip, request_id)
    VALUES (core.ctx_tenant_id(), p_branch_id, 'user', core.ctx_user_id(), p_action, p_entity_type, p_entity_id,
            coalesce(p_data, '{}'::jsonb), core.ctx_ip(), core.ctx_request_id())
$$;

COMMIT;
