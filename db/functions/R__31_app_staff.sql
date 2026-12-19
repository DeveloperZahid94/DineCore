-- =============================================================================
-- app.* staff management: roles, list, invite, update, archive.
-- Rules:
--   * You may only assign/manage roles ranked strictly BELOW your own
--     (owner > admin > branch_manager > ...). Nobody can create an owner.
--   * Branch-limited managers may only grant branches they can access, and
--     only manage staff inside their branches.
--   * You cannot change your own role or status.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Rank of the current user's role (lower = more powerful).
CREATE OR REPLACE FUNCTION app._actor_rank() RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT r.rank FROM core.users u JOIN core.roles r ON r.code = u.role_code
    WHERE u.id = core.ctx_user_id() AND u.tenant_id = core.ctx_tenant_id()
$$;
REVOKE EXECUTE ON FUNCTION app._actor_rank() FROM dinecore_app;

-- Branches the actor can access (NULL = all branches).
CREATE OR REPLACE FUNCTION app._actor_branches() RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN core.has_permission('branch.all') THEN NULL
                ELSE coalesce((SELECT array_agg(branch_id) FROM core.user_branch_assignments
                               WHERE user_id = core.ctx_user_id()), '{}') END
$$;
REVOKE EXECUTE ON FUNCTION app._actor_branches() FROM dinecore_app;

-- Can the actor manage this (existing) user?
CREATE OR REPLACE FUNCTION app._assert_can_manage_user(p_user_id uuid) RETURNS core.users
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user  core.users%ROWTYPE;
    v_rank  int;
    v_scope uuid[] := app._actor_branches();
BEGIN
    SELECT * INTO v_user FROM core.users WHERE id = p_user_id AND archived_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Staff member not found' USING ERRCODE = 'DC404';
    END IF;
    SELECT rank INTO v_rank FROM core.roles WHERE code = v_user.role_code;
    IF v_rank <= app._actor_rank() THEN
        RAISE EXCEPTION 'You cannot manage someone with an equal or higher role' USING ERRCODE = 'DC403', HINT = 'rank';
    END IF;
    IF v_scope IS NOT NULL AND EXISTS (
        SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = p_user_id AND NOT (a.branch_id = ANY (v_scope))
    ) THEN
        RAISE EXCEPTION 'Staff member not found' USING ERRCODE = 'DC404';
    END IF;
    RETURN v_user;
END $$;
REVOKE EXECUTE ON FUNCTION app._assert_can_manage_user(uuid) FROM dinecore_app;

-- Validate a role is assignable and branches are grantable by the actor.
CREATE OR REPLACE FUNCTION app._assert_assignable(p_role text, p_branch_ids uuid[]) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_rank int;
    v_b    uuid;
BEGIN
    SELECT rank INTO v_rank FROM core.roles WHERE code = p_role;
    IF v_rank IS NULL THEN
        RAISE EXCEPTION 'Unknown role %', p_role USING ERRCODE = 'DC400', HINT = 'role';
    END IF;
    IF v_rank <= app._actor_rank() THEN
        RAISE EXCEPTION 'You can only assign roles below your own' USING ERRCODE = 'DC403', HINT = 'rank';
    END IF;
    FOREACH v_b IN ARRAY coalesce(p_branch_ids, '{}') LOOP
        IF NOT core.can_access_branch(v_b) THEN
            RAISE EXCEPTION 'Branch not found' USING ERRCODE = 'DC404';
        END IF;
    END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION app._assert_assignable(text, uuid[]) FROM dinecore_app;

-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.roles_list()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_rank int;
BEGIN
    PERFORM core.assert_permission('staff.read');
    v_rank := app._actor_rank();
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                   'code', r.code, 'name', r.name, 'description', r.description, 'rank', r.rank,
                   'assignable', r.rank > v_rank,
                   'permissions', (SELECT coalesce(jsonb_agg(rp.permission_code ORDER BY rp.permission_code), '[]')
                                   FROM core.role_permissions rp WHERE rp.role_code = r.code))
               ORDER BY r.rank, r.name)
        FROM core.roles r), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.staff_list()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_scope uuid[];
BEGIN
    PERFORM core.assert_permission('staff.read');
    v_scope := app._actor_branches();
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                   'id', u.id, 'email', u.email, 'fullName', u.full_name, 'phone', u.phone,
                   'role', u.role_code, 'roleName', r.name, 'rank', r.rank, 'status', u.status,
                   'branchIds', coalesce((SELECT jsonb_agg(a.branch_id) FROM core.user_branch_assignments a WHERE a.user_id = u.id), '[]'),
                   'lastLoginAt', u.last_login_at, 'createdAt', u.created_at, 'version', u.version,
                   'isSelf', u.id = core.ctx_user_id(),
                   'temporaryPassword', u.must_change_password,
                   'maxTables', u.max_tables, 'capacity', core.waiter_capacity(u.role_code, u.max_tables),
                   'onShift', EXISTS (SELECT 1 FROM core.staff_shifts sh WHERE sh.user_id = u.id AND sh.ended_at IS NULL),
                   -- V038: pages they can open (null = all their role allows) and their planned shift.
                   'pages', to_jsonb(u.pages),
                   'shift', CASE WHEN u.shift_code IS NOT NULL THEN jsonb_build_object(
                                'code', u.shift_code, 'starts', to_char(u.shift_starts, 'HH24:MI'), 'ends', to_char(u.shift_ends, 'HH24:MI')) END)
               ORDER BY r.rank, u.full_name)
        FROM core.users u JOIN core.roles r ON r.code = u.role_code
        WHERE u.archived_at IS NULL
          AND (v_scope IS NULL OR u.id = core.ctx_user_id() OR EXISTS (
                SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = u.id AND a.branch_id = ANY (v_scope)))
    ), '[]');
END $$;

-- Adds a staff member (shared by invite and create). With a password hash the person
-- is active at once on a temporary password; without one they wait for their invitation.
CREATE OR REPLACE FUNCTION app._staff_insert(
    p_email         text,
    p_full_name     text,
    p_role          text,
    p_branch_ids    uuid[],
    p_password_hash text,
    p_expires_at    timestamptz
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user  uuid;
    v_limit int;
    v_count int;
    v_b     uuid;
BEGIN
    PERFORM core.assert_permission('staff.manage');
    PERFORM app._assert_assignable(p_role, p_branch_ids);
    IF coalesce(array_length(p_branch_ids, 1), 0) = 0 AND p_role NOT IN ('admin', 'auditor') THEN
        RAISE EXCEPTION 'Assign at least one branch' USING ERRCODE = 'DC400', HINT = 'branches';
    END IF;
    IF p_password_hash IS NOT NULL AND (p_password_hash NOT LIKE '$argon2id$%' OR p_expires_at IS NULL OR p_expires_at <= now()) THEN
        RAISE EXCEPTION 'A temporary password needs an Argon2id hash and a future expiry' USING ERRCODE = 'DC400';
    END IF;

    SELECT p.max_staff INTO v_limit FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
     WHERE t.id = core.ctx_tenant_id() FOR UPDATE OF t;
    SELECT count(*) INTO v_count FROM core.users WHERE archived_at IS NULL;
    IF v_count >= v_limit THEN
        RAISE EXCEPTION 'Your plan allows % staff accounts. Upgrade to add more.', v_limit USING ERRCODE = 'DC422', HINT = 'plan_limit';
    END IF;

    BEGIN
        INSERT INTO core.users (tenant_id, email, full_name, role_code, status,
                                password_hash, password_changed_at, must_change_password, password_expires_at)
        VALUES (core.ctx_tenant_id(), lower(trim(p_email)), trim(p_full_name), p_role,
                CASE WHEN p_password_hash IS NULL THEN 'invited' ELSE 'active' END,
                p_password_hash, CASE WHEN p_password_hash IS NOT NULL THEN now() END,
                p_password_hash IS NOT NULL, p_expires_at)
        RETURNING id INTO v_user;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This email is already registered' USING ERRCODE = 'DC409', HINT = 'email_taken';
    END;

    FOREACH v_b IN ARRAY coalesce(p_branch_ids, '{}') LOOP
        INSERT INTO core.user_branch_assignments (tenant_id, user_id, branch_id) VALUES (core.ctx_tenant_id(), v_user, v_b);
    END LOOP;
    RETURN v_user;
END $$;
REVOKE EXECUTE ON FUNCTION app._staff_insert(text, text, text, uuid[], text, timestamptz) FROM dinecore_app;

-- What the email and the "show once" card need.
CREATE OR REPLACE FUNCTION app._staff_notice(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'userId', u.id, 'email', u.email, 'fullName', u.full_name,
        'tenantName', (SELECT name FROM core.tenants WHERE id = core.ctx_tenant_id()),
        'inviterName', (SELECT full_name FROM core.users WHERE id = core.ctx_user_id()),
        'roleName', r.name)
    FROM core.users u JOIN core.roles r ON r.code = u.role_code
    WHERE u.id = p_user_id
$$;
REVOKE EXECUTE ON FUNCTION app._staff_notice(uuid) FROM dinecore_app;

-- Creates an invited user and an invitation token (hash). Returns details for the email.
CREATE OR REPLACE FUNCTION app.staff_invite(
    p_email       text,
    p_full_name   text,
    p_role        text,
    p_branch_ids  uuid[],
    p_token_hash  bytea,
    p_expires_at  timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user uuid;
BEGIN
    v_user := app._staff_insert(p_email, p_full_name, p_role, p_branch_ids, NULL, NULL);
    INSERT INTO core.user_invitations (tenant_id, user_id, token_hash, expires_at, created_by)
    VALUES (core.ctx_tenant_id(), v_user, p_token_hash, p_expires_at, core.ctx_user_id());
    PERFORM core.audit('staff.invited', 'user', v_user, jsonb_build_object('email', lower(p_email), 'role', p_role));
    RETURN app._staff_notice(v_user);
END $$;

-- Adds someone who can sign in straight away with a temporary password the manager
-- hands over (no email needed). They must choose their own at the first sign-in.
CREATE OR REPLACE FUNCTION app.staff_create(
    p_email         text,
    p_full_name     text,
    p_role          text,
    p_branch_ids    uuid[],
    p_password_hash text,
    p_expires_at    timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user uuid;
BEGIN
    IF p_password_hash IS NULL THEN
        RAISE EXCEPTION 'A temporary password is required' USING ERRCODE = 'DC400';
    END IF;
    v_user := app._staff_insert(p_email, p_full_name, p_role, p_branch_ids, p_password_hash, p_expires_at);
    PERFORM core.audit('staff.created', 'user', v_user,
                       jsonb_build_object('email', lower(p_email), 'role', p_role, 'temporaryPassword', true));
    RETURN app._staff_notice(v_user);
END $$;

-- A manager gives someone below them a new temporary password: forgotten password,
-- or an invitation never accepted (this activates them). Every device they are
-- signed in on is signed out; they choose their own password at the next sign-in.
CREATE OR REPLACE FUNCTION app.staff_reset_password(p_user_id uuid, p_password_hash text, p_expires_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user core.users;
BEGIN
    PERFORM core.assert_permission('staff.manage');
    IF p_user_id = core.ctx_user_id() THEN
        RAISE EXCEPTION 'Use Change password for your own account' USING ERRCODE = 'DC422', HINT = 'self';
    END IF;
    v_user := app._assert_can_manage_user(p_user_id);   -- 404 outside your scope, 403 for equal or higher roles
    IF v_user.status = 'disabled' THEN
        RAISE EXCEPTION 'This person is switched off. Switch them on first.' USING ERRCODE = 'DC422', HINT = 'user_disabled';
    END IF;
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' OR p_expires_at IS NULL OR p_expires_at <= now() THEN
        RAISE EXCEPTION 'A temporary password needs an Argon2id hash and a future expiry' USING ERRCODE = 'DC400';
    END IF;

    UPDATE core.users
       SET password_hash = p_password_hash, password_changed_at = now(), status = 'active',
           must_change_password = true, password_expires_at = p_expires_at,
           failed_login_count = 0, locked_until = NULL
     WHERE id = p_user_id;
    UPDATE core.user_invitations SET revoked_at = now()
     WHERE user_id = p_user_id AND accepted_at IS NULL AND revoked_at IS NULL;
    PERFORM core.end_sessions(p_user_id, 'password_reset');
    PERFORM core.audit(CASE WHEN v_user.status = 'invited' THEN 'staff.activated' ELSE 'staff.password_reset' END,
                       'user', p_user_id, jsonb_build_object('email', v_user.email));
    RETURN app._staff_notice(p_user_id);
END $$;

-- New invitation link for someone who has not accepted yet.
CREATE OR REPLACE FUNCTION app.staff_reinvite(p_user_id uuid, p_token_hash bytea, p_expires_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_user core.users;
BEGIN
    PERFORM core.assert_permission('staff.manage');
    v_user := app._assert_can_manage_user(p_user_id);
    IF v_user.status <> 'invited' THEN
        RAISE EXCEPTION 'This person has already joined' USING ERRCODE = 'DC422', HINT = 'already_active';
    END IF;
    UPDATE core.user_invitations SET revoked_at = now()
     WHERE user_id = p_user_id AND accepted_at IS NULL AND revoked_at IS NULL;
    INSERT INTO core.user_invitations (tenant_id, user_id, token_hash, expires_at, created_by)
    VALUES (core.ctx_tenant_id(), p_user_id, p_token_hash, p_expires_at, core.ctx_user_id());
    PERFORM core.audit('staff.reinvited', 'user', p_user_id);
    RETURN jsonb_build_object(
        'email', v_user.email, 'fullName', v_user.full_name,
        'tenantName', (SELECT name FROM core.tenants WHERE id = core.ctx_tenant_id()),
        'inviterName', (SELECT full_name FROM core.users WHERE id = core.ctx_user_id()),
        'roleName', (SELECT name FROM core.roles WHERE code = v_user.role_code));
END $$;

CREATE OR REPLACE FUNCTION app.staff_update(
    p_user_id    uuid,
    p_version    int,
    p_full_name  text,
    p_phone      text,
    p_role       text,
    p_branch_ids uuid[],
    p_status     text
)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user    core.users;
    v_version int;
    v_scope   uuid[];
    v_b       uuid;
BEGIN
    PERFORM core.assert_permission('staff.manage');

    IF p_user_id = core.ctx_user_id() THEN
        -- Self-service: profile fields only.
        UPDATE core.users SET full_name = trim(p_full_name), phone = p_phone
         WHERE id = p_user_id AND version = p_version RETURNING version INTO v_version;
    ELSE
        v_user := app._assert_can_manage_user(p_user_id);
        PERFORM app._assert_assignable(p_role, p_branch_ids);
        IF p_status NOT IN ('active', 'disabled') THEN
            RAISE EXCEPTION 'Invalid status' USING ERRCODE = 'DC400', HINT = 'status';
        END IF;

        UPDATE core.users
           SET full_name = trim(p_full_name), phone = p_phone, role_code = p_role,
               status = CASE WHEN status = 'invited' THEN 'invited' ELSE p_status END
         WHERE id = p_user_id AND version = p_version
        RETURNING version INTO v_version;

        IF v_version IS NOT NULL AND p_status = 'disabled' THEN
            -- Signed-in devices stop at once (session check + outbox), not when the token expires.
            PERFORM core.end_sessions(p_user_id, 'disabled');
        END IF;

        IF v_version IS NOT NULL THEN
            -- Sync branch assignments within the actor's own scope.
            v_scope := app._actor_branches();
            DELETE FROM core.user_branch_assignments a
             WHERE a.user_id = p_user_id
               AND NOT (a.branch_id = ANY (coalesce(p_branch_ids, '{}')))
               AND (v_scope IS NULL OR a.branch_id = ANY (v_scope));
            FOREACH v_b IN ARRAY coalesce(p_branch_ids, '{}') LOOP
                INSERT INTO core.user_branch_assignments (tenant_id, user_id, branch_id)
                VALUES (core.ctx_tenant_id(), p_user_id, v_b) ON CONFLICT DO NOTHING;
            END LOOP;
        END IF;
    END IF;

    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This staff member was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('staff.updated', 'user', p_user_id,
                       jsonb_build_object('role', p_role, 'status', p_status, 'branches', p_branch_ids));
    RETURN v_version;
END $$;

-- Which pages someone can open and the shift they normally work (V038). Its own step
-- after staff_create / staff_invite / staff_update, in the same transaction (like
-- staff_set_capacity); returns the record's latest version.
--   p_pages  page codes (core.page_allows); NULL = everything their role allows.
--            Pages never add to the role: the role stays the ceiling.
--   p_shift_code NULL clears the shift; otherwise its start and end are required
--            (an end before the start runs past midnight).
-- Your own pages cannot be changed here (only your shift).
CREATE OR REPLACE FUNCTION app.staff_set_access(
    p_user_id      uuid,
    p_pages        text[],
    p_shift_code   text,
    p_shift_starts time,
    p_shift_ends   time
)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_user core.users; v_pages text[]; v_version int;
BEGIN
    PERFORM core.assert_permission('staff.manage');
    IF p_user_id = core.ctx_user_id() THEN
        SELECT * INTO v_user FROM core.users WHERE id = p_user_id;
        v_pages := v_user.pages;
    ELSE
        v_user := app._assert_can_manage_user(p_user_id);
        IF p_pages IS NOT NULL THEN
            IF EXISTS (SELECT 1 FROM unnest(p_pages) p WHERE NOT (p = ANY (ARRAY['dashboard', 'orders', 'kitchen', 'floor', 'cashier', 'bills',
                         'expenses', 'menu', 'tables', 'staff', 'payroll', 'settings', 'reports', 'audit']))) THEN
                RAISE EXCEPTION 'Unknown page' USING ERRCODE = 'DC400', HINT = 'pages';
            END IF;
            SELECT coalesce(array_agg(DISTINCT p ORDER BY p), '{}') INTO v_pages FROM unnest(p_pages) p;
        END IF;
    END IF;
    IF (p_shift_code IS NULL) <> (p_shift_starts IS NULL) OR (p_shift_code IS NULL) <> (p_shift_ends IS NULL) THEN
        RAISE EXCEPTION 'A shift needs a start and an end time' USING ERRCODE = 'DC400', HINT = 'shift';
    END IF;
    IF p_shift_code IS NOT NULL AND p_shift_code NOT IN ('morning', 'afternoon', 'evening', 'night', 'day', 'day_night', 'custom') THEN
        RAISE EXCEPTION 'Unknown shift' USING ERRCODE = 'DC400', HINT = 'shift';
    END IF;
    IF v_user.pages IS NOT DISTINCT FROM v_pages AND v_user.shift_code IS NOT DISTINCT FROM p_shift_code
       AND v_user.shift_starts IS NOT DISTINCT FROM p_shift_starts AND v_user.shift_ends IS NOT DISTINCT FROM p_shift_ends THEN
        RETURN v_user.version;
    END IF;
    UPDATE core.users
       SET pages = v_pages, shift_code = p_shift_code, shift_starts = p_shift_starts, shift_ends = p_shift_ends
     WHERE id = p_user_id
    RETURNING version INTO v_version;
    PERFORM core.audit('staff.access_set', 'user', p_user_id, jsonb_build_object(
        'pages', to_jsonb(v_pages), 'shift', p_shift_code,
        'starts', to_char(p_shift_starts, 'HH24:MI'), 'ends', to_char(p_shift_ends, 'HH24:MI')));
    RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION app.staff_archive(p_user_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('staff.manage');
    IF p_user_id = core.ctx_user_id() THEN
        RAISE EXCEPTION 'You cannot remove yourself' USING ERRCODE = 'DC422', HINT = 'self';
    END IF;
    PERFORM app._assert_can_manage_user(p_user_id);
    -- Someone invited who never set a password stays 'invited' (a disabled account must
    -- have a password: users_check); archived_at removes them, and their invite is revoked below.
    UPDATE core.users SET archived_at = now(), status = CASE WHEN status = 'invited' THEN 'invited' ELSE 'disabled' END
     WHERE id = p_user_id AND version = p_version;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This staff member was changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    UPDATE core.user_invitations SET revoked_at = now() WHERE user_id = p_user_id AND accepted_at IS NULL AND revoked_at IS NULL;
    PERFORM core.end_sessions(p_user_id, 'archived');
    PERFORM core.audit('staff.removed', 'user', p_user_id);
END $$;

-- Recent audit trail.
CREATE OR REPLACE FUNCTION app.audit_list(p_limit int DEFAULT 100, p_before timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('audit.read');
    RETURN coalesce((
        SELECT jsonb_agg(x ORDER BY (x->>'createdAt') DESC) FROM (
            SELECT jsonb_build_object(
                'id', a.id, 'action', a.action, 'entityType', a.entity_type, 'entityId', a.entity_id,
                'actorType', a.actor_type, 'actorName', u.full_name, 'branchId', a.branch_id,
                'data', a.data, 'ip', host(a.ip), 'createdAt', a.created_at) AS x
            FROM core.audit_logs a LEFT JOIN core.users u ON u.id = a.actor_id
            WHERE p_before IS NULL OR a.created_at < p_before
            ORDER BY a.created_at DESC
            LIMIT least(greatest(p_limit, 1), 500)) s), '[]');
END $$;

COMMIT;
