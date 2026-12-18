-- =============================================================================
-- sys.auth_* — authentication functions that run BEFORE a tenant context
-- exists (register, login, refresh, logout, password reset).
--
-- SECURITY DEFINER, owned by dinecore_owner (table owner => RLS not applied).
-- These are the most security-sensitive functions in the system:
--   * every query is explicitly scoped by user / token hash
--   * they never return password hashes except to the login lookup
--   * tokens arrive already hashed (SHA-256) — raw tokens never reach the DB
--
-- Passwords are hashed with Argon2id in the API; the DB only stores the hash.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Signatures changed (V033: session id, replace-the-other-device): recreate.
DROP FUNCTION IF EXISTS core.user_claims(uuid);
DROP FUNCTION IF EXISTS sys.auth_login_complete(uuid, boolean, bytea, timestamptz, inet, text);
DROP FUNCTION IF EXISTS sys.auth_revoke_session(bytea);

-- -----------------------------------------------------------------------------
-- Session rules from tenants.settings (V033). Internal.
--   idleMinutes: sign out after this many minutes without use; NULL = off.
--   oneDevice:   one device at a time per person; on unless set to false.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.idle_minutes(p_settings jsonb)
RETURNS int
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN jsonb_typeof(p_settings->'idleMinutes') = 'number'
                THEN (p_settings->>'idleMinutes')::numeric::int END
$$;

CREATE OR REPLACE FUNCTION core.one_device(p_settings jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(p_settings->'oneDevice' <> 'false'::jsonb, true)
$$;

-- A sign-in still counts as "in use" if it is open and, when an idle limit is set,
-- refreshed within that limit plus 20 minutes. An open app refreshes every ~14
-- minutes, so only a closed or sleeping app goes quiet for longer.
CREATE OR REPLACE FUNCTION core.session_in_use(p_created timestamptz, p_idle int)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_idle IS NULL OR p_created > now() - make_interval(mins => p_idle + 20)
$$;

-- End every open sign-in of a user (except p_keep), and tell those devices
-- through the outbox so they leave at once.
-- SECURITY DEFINER: app.staff_reset_password (dinecore_exec, after its own permission
-- and rank checks) may end a colleague's sign-ins without touching refresh_tokens itself.
CREATE OR REPLACE FUNCTION core.end_sessions(p_user_id uuid, p_reason text, p_keep uuid DEFAULT NULL)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    WITH ended AS (
        UPDATE core.refresh_tokens SET revoked_at = now(), revoked_reason = p_reason
         WHERE user_id = p_user_id AND revoked_at IS NULL AND family_id IS DISTINCT FROM p_keep
        RETURNING tenant_id, family_id
    )
    INSERT INTO core.outbox_events (tenant_id, topic, payload)
    SELECT DISTINCT tenant_id, 'auth.session_ended', jsonb_build_object('sid', family_id, 'reason', p_reason)
    FROM ended
$$;
REVOKE ALL ON FUNCTION core.idle_minutes(jsonb), core.one_device(jsonb), core.session_in_use(timestamptz, int),
                       core.end_sessions(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.idle_minutes(jsonb), core.one_device(jsonb) TO dinecore_exec;
REVOKE ALL ON FUNCTION core.session_in_use(timestamptz, int) FROM dinecore_exec;
GRANT EXECUTE ON FUNCTION core.end_sessions(uuid, text, uuid) TO dinecore_exec;

-- -----------------------------------------------------------------------------
-- Claims embedded in the access token. Internal (not granted to the API).
-- p_session_id is the sign-in (refresh-token family) the token belongs to.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.user_claims(p_user_id uuid, p_session_id uuid DEFAULT NULL)
RETURNS SETOF core.user_claims_type
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT u.id, u.tenant_id, u.email::text, u.full_name, u.role_code,
           -- Permissions of modules that are off for this restaurant are left out (R__09).
           coalesce(array_agg(DISTINCT rp.permission_code)
                    FILTER (WHERE rp.permission_code IS NOT NULL AND core.tenant_permission_on(u.tenant_id, rp.permission_code)
                              -- ...and to the pages chosen for them (V038, R__10).
                              AND core.page_allows(u.pages, rp.permission_code)), '{}'),
           bool_or(rp.permission_code = 'branch.all') IS TRUE,
           coalesce((SELECT array_agg(a.branch_id ORDER BY a.branch_id)
                     FROM core.user_branch_assignments a
                     JOIN core.branches b ON b.id = a.branch_id AND b.archived_at IS NULL
                     WHERE a.user_id = u.id), '{}'),
           t.name, t.status, u.must_change_password,
           p_session_id, core.idle_minutes(t.settings), u.pages
    FROM core.users u
    JOIN core.tenants t ON t.id = u.tenant_id
    LEFT JOIN core.role_permissions rp ON rp.role_code = u.role_code
    WHERE u.id = p_user_id AND u.status = 'active' AND u.archived_at IS NULL
    GROUP BY u.id, t.id
$$;
REVOKE ALL ON FUNCTION core.user_claims(uuid, uuid) FROM PUBLIC, dinecore_exec;

-- -----------------------------------------------------------------------------
-- Register a restaurant: tenant + owner + first branch, atomically.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_register_tenant(
    p_restaurant_name text,
    p_slug            text,
    p_currency        text,
    p_owner_name      text,
    p_email           text,
    p_password_hash   text,
    p_branch_name     text,
    p_timezone        text,
    p_ip              inet DEFAULT NULL
)
RETURNS TABLE (tenant_id uuid, user_id uuid, branch_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_plan   core.subscription_plans%ROWTYPE;
    v_tenant uuid;
    v_user   uuid;
    v_branch uuid;
BEGIN
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
        RAISE EXCEPTION 'Unknown timezone %', p_timezone USING ERRCODE = 'DC400';
    END IF;

    SELECT * INTO STRICT v_plan FROM core.subscription_plans WHERE code = 'trial';

    BEGIN
        INSERT INTO core.tenants (name, slug, plan_id, plan_expires_at, currency)
        VALUES (trim(p_restaurant_name), lower(p_slug), v_plan.id,
                CASE WHEN v_plan.trial_days > 0 THEN now() + make_interval(days => v_plan.trial_days) END, upper(p_currency))
        RETURNING id INTO v_tenant;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This restaurant URL is already taken' USING ERRCODE = 'DC409', HINT = 'slug_taken';
    END;

    BEGIN
        INSERT INTO core.users (tenant_id, email, password_hash, full_name, role_code, status, password_changed_at)
        VALUES (v_tenant, lower(trim(p_email)), p_password_hash, trim(p_owner_name), 'owner', 'active', now())
        RETURNING id INTO v_user;
        UPDATE core.tenants SET billing_email = lower(trim(p_email)) WHERE id = v_tenant;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'An account with this email already exists' USING ERRCODE = 'DC409', HINT = 'email_taken';
    END;

    INSERT INTO core.branches (tenant_id, name, timezone)
    VALUES (v_tenant, trim(p_branch_name), p_timezone)
    RETURNING id INTO v_branch;

    INSERT INTO core.user_branch_assignments (tenant_id, user_id, branch_id)
    VALUES (v_tenant, v_user, v_branch);

    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, ip, data)
    VALUES (v_tenant, 'user', v_user, 'tenant.registered', 'tenant', v_tenant, p_ip,
            jsonb_build_object('slug', lower(p_slug), 'branch_id', v_branch));

    RETURN QUERY SELECT v_tenant, v_user, v_branch;
END $$;

-- -----------------------------------------------------------------------------
-- Login step 1: look up the credential (API verifies the Argon2 hash).
-- Returns no row for unknown emails; the API must still run a dummy verify
-- to keep response timing uniform.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_login_lookup(p_email text)
RETURNS TABLE (user_id uuid, password_hash text, user_status text, locked_until timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT u.id, u.password_hash, u.status, u.locked_until
    FROM core.users u
    WHERE u.email = lower(trim(p_email)) AND u.archived_at IS NULL
$$;

-- -----------------------------------------------------------------------------
-- Login step 2: record the outcome. 5 consecutive failures lock the account
-- for 15 minutes. On success, opens a new session family and returns claims.
--
-- One device at a time (V033, unless the restaurant turned it off): if the person
-- is still signed in elsewhere, this refuses with DC409 'session_active' (DETAIL:
-- that device and when it was last used) so the app can ask "sign in here
-- instead?". Called again with p_replace = true, it ends the other sign-in.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_login_complete(
    p_user_id    uuid,
    p_success    boolean,
    p_token_hash bytea,          -- SHA-256 of the new refresh token (NULL on failure)
    p_expires_at timestamptz,
    p_ip         inet,
    p_user_agent text,
    p_replace    boolean DEFAULT false
)
RETURNS SETOF core.user_claims_type
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user     core.users%ROWTYPE;
    v_settings jsonb;
    v_family   uuid := uuidv7();
    v_other    core.refresh_tokens%ROWTYPE;
BEGIN
    SELECT * INTO v_user FROM core.users WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid credentials' USING ERRCODE = 'DC401';
    END IF;

    IF NOT p_success THEN
        UPDATE core.users
           SET failed_login_count = failed_login_count + 1,
               locked_until = CASE WHEN failed_login_count + 1 >= 5
                                   THEN now() + interval '15 minutes' ELSE locked_until END
         WHERE id = p_user_id;
        INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, ip)
        VALUES (v_user.tenant_id, 'user', p_user_id, 'auth.login_failed', 'user', p_user_id, p_ip);
        RETURN;
    END IF;

    IF v_user.status <> 'active' OR (v_user.locked_until IS NOT NULL AND v_user.locked_until > now()) THEN
        RAISE EXCEPTION 'Invalid credentials' USING ERRCODE = 'DC401';
    END IF;

    -- The password was right, so these specific messages reveal nothing new.
    IF v_user.must_change_password AND v_user.password_expires_at IS NOT NULL AND v_user.password_expires_at <= now() THEN
        RAISE EXCEPTION 'This temporary password has expired' USING ERRCODE = 'DC401', HINT = 'temp_password_expired';
    END IF;
    IF EXISTS (SELECT 1 FROM core.tenants WHERE id = v_user.tenant_id AND status = 'closed') THEN
        RAISE EXCEPTION 'This restaurant''s membership has ended' USING ERRCODE = 'DC403', HINT = 'membership_ended';
    END IF;

    SELECT settings INTO v_settings FROM core.tenants WHERE id = v_user.tenant_id;
    IF core.one_device(v_settings) THEN
        SELECT * INTO v_other FROM core.refresh_tokens r
         WHERE r.user_id = p_user_id AND r.revoked_at IS NULL AND r.expires_at > now()
           AND core.session_in_use(r.created_at, core.idle_minutes(v_settings))
         ORDER BY r.created_at DESC
         LIMIT 1;
        IF FOUND AND NOT p_replace THEN
            -- Nothing was written yet, so raising loses nothing.
            RAISE EXCEPTION 'This account is already signed in on another device'
                  USING ERRCODE = 'DC409', HINT = 'session_active',
                        DETAIL = jsonb_build_object('device', v_other.user_agent, 'lastSeen', v_other.created_at)::text;
        END IF;
        IF FOUND THEN
            PERFORM core.end_sessions(p_user_id, 'replaced');
            INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, ip, data)
            VALUES (v_user.tenant_id, 'user', p_user_id, 'auth.session_replaced', 'user', p_user_id, p_ip,
                    jsonb_build_object('endedSession', v_other.family_id));
        END IF;
    END IF;

    UPDATE core.users
       SET failed_login_count = 0, locked_until = NULL, last_login_at = now()
     WHERE id = p_user_id;

    INSERT INTO core.refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent)
    VALUES (v_user.tenant_id, p_user_id, v_family, p_token_hash, p_expires_at, p_ip, left(p_user_agent, 300));

    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, ip)
    VALUES (v_user.tenant_id, 'user', p_user_id, 'auth.login', 'user', p_user_id, p_ip);

    RETURN QUERY SELECT * FROM core.user_claims(p_user_id, v_family);
END $$;

-- -----------------------------------------------------------------------------
-- Refresh-token rotation with reuse detection.
-- Presenting an already-rotated token revokes the entire family (theft signal).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_rotate_session(
    p_old_hash   bytea,
    p_new_hash   bytea,
    p_expires_at timestamptz,
    p_ip         inet,
    p_user_agent text
)
RETURNS SETOF core.user_claims_type
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_tok  core.refresh_tokens%ROWTYPE;
    v_new  uuid;
    v_idle int;
BEGIN
    SELECT * INTO v_tok FROM core.refresh_tokens WHERE token_hash = p_old_hash FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid session' USING ERRCODE = 'DC401';
    END IF;

    -- IMPORTANT: when we revoke something below we RETURN (zero rows) instead of
    -- RAISE, because an exception would roll the revocation back. The API treats
    -- zero rows as 401.
    IF v_tok.revoked_at IS NOT NULL THEN
        IF v_tok.revoked_reason = 'rotated' THEN
            UPDATE core.refresh_tokens SET revoked_at = now(), revoked_reason = 'reuse_detected'
             WHERE family_id = v_tok.family_id AND revoked_at IS NULL;
            INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, ip)
            VALUES (v_tok.tenant_id, 'user', v_tok.user_id, 'auth.refresh_reuse_detected', 'user', v_tok.user_id, p_ip);
        END IF;
        -- Nothing written on this path, so the app can be told why.
        IF v_tok.revoked_reason = 'replaced' THEN
            RAISE EXCEPTION 'You were signed out because your account signed in on another device.'
                  USING ERRCODE = 'DC401', HINT = 'session_replaced';
        END IF;
        RETURN;
    END IF;

    IF v_tok.expires_at <= now() THEN
        RETURN;
    END IF;

    -- Idle limit (V033): an open app refreshes every ~14 minutes, so a longer gap
    -- means it was closed or asleep. Nothing is written, so raising is safe; the
    -- sign-in simply stays unusable (and no longer counts as "in use").
    v_idle := core.idle_minutes((SELECT settings FROM core.tenants WHERE id = v_tok.tenant_id));
    IF NOT core.session_in_use(v_tok.created_at, v_idle) THEN
        RAISE EXCEPTION 'You were signed out after % minutes without activity.', v_idle
              USING ERRCODE = 'DC401', HINT = 'session_idle';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM core.users u JOIN core.tenants t ON t.id = u.tenant_id
                   WHERE u.id = v_tok.user_id AND u.status = 'active' AND u.archived_at IS NULL AND t.status <> 'closed') THEN
        UPDATE core.refresh_tokens SET revoked_at = now(), revoked_reason = 'user_inactive'
         WHERE family_id = v_tok.family_id AND revoked_at IS NULL;
        RETURN;
    END IF;

    INSERT INTO core.refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent)
    VALUES (v_tok.tenant_id, v_tok.user_id, v_tok.family_id, p_new_hash, p_expires_at, p_ip, left(p_user_agent, 300))
    RETURNING id INTO v_new;

    UPDATE core.refresh_tokens SET revoked_at = now(), revoked_reason = 'rotated', replaced_by = v_new
     WHERE id = v_tok.id;

    RETURN QUERY SELECT * FROM core.user_claims(v_tok.user_id, v_tok.family_id);
END $$;

-- -----------------------------------------------------------------------------
-- Is the sign-in an access token belongs to still open? The API asks on each
-- request (cached briefly), so a device signed out elsewhere stops at once,
-- not when its 15-minute token runs out.
--   'active' | 'replaced' (signed in on another device) | 'ended' (anything else)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_session_state(p_session_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN bool_or(revoked_at IS NULL AND expires_at > now()) THEN 'active'
                WHEN (array_agg(revoked_reason ORDER BY created_at DESC))[1] = 'replaced' THEN 'replaced'
                ELSE 'ended' END
    FROM core.refresh_tokens
    WHERE family_id = p_session_id
$$;

-- Logout: revoke the whole session family of the presented token. Other tabs
-- of that sign-in are told through the outbox, so they leave at once.
-- Returns the session id (NULL for an unknown token).
CREATE OR REPLACE FUNCTION sys.auth_revoke_session(p_token_hash bytea)
RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    WITH ended AS (
        UPDATE core.refresh_tokens SET revoked_at = now(), revoked_reason = 'logout'
         WHERE revoked_at IS NULL
           AND family_id = (SELECT family_id FROM core.refresh_tokens WHERE token_hash = p_token_hash)
        RETURNING tenant_id, family_id
    )
    , told AS (
        INSERT INTO core.outbox_events (tenant_id, topic, payload)
        SELECT DISTINCT tenant_id, 'auth.session_ended', jsonb_build_object('sid', family_id, 'reason', 'logout')
        FROM ended
    )
    SELECT family_id FROM core.refresh_tokens WHERE token_hash = p_token_hash
$$;

-- -----------------------------------------------------------------------------
-- Password reset. The request function returns a row only if the account
-- exists (so the API knows whether to send an email) — the API must respond
-- identically either way.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_request_password_reset(
    p_email      text,
    p_token_hash bytea,
    p_expires_at timestamptz
)
RETURNS TABLE (user_id uuid, full_name text, email text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user core.users%ROWTYPE;
BEGIN
    SELECT * INTO v_user FROM core.users
     WHERE email = lower(trim(p_email)) AND archived_at IS NULL AND status = 'active';
    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- Only the newest reset link is valid.
    UPDATE core.password_reset_tokens SET used_at = now() WHERE user_id = v_user.id AND used_at IS NULL;
    INSERT INTO core.password_reset_tokens (user_id, token_hash, expires_at)
    VALUES (v_user.id, p_token_hash, p_expires_at);

    RETURN QUERY SELECT v_user.id, v_user.full_name, v_user.email::text;
END $$;

CREATE OR REPLACE FUNCTION sys.auth_reset_password(p_token_hash bytea, p_password_hash text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_tok core.password_reset_tokens%ROWTYPE;
    v_tenant uuid;
BEGIN
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;

    SELECT * INTO v_tok FROM core.password_reset_tokens WHERE token_hash = p_token_hash FOR UPDATE;
    IF NOT FOUND OR v_tok.used_at IS NOT NULL OR v_tok.expires_at <= now() THEN
        RAISE EXCEPTION 'This reset link is invalid or has expired' USING ERRCODE = 'DC400';
    END IF;

    UPDATE core.password_reset_tokens SET used_at = now() WHERE id = v_tok.id;
    UPDATE core.users
       SET password_hash = p_password_hash, password_changed_at = now(),
           failed_login_count = 0, locked_until = NULL,
           must_change_password = false, password_expires_at = NULL
     WHERE id = v_tok.user_id
    RETURNING tenant_id INTO v_tenant;

    -- Sign out everywhere (devices still open are told at once).
    PERFORM core.end_sessions(v_tok.user_id, 'password_reset');

    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id)
    VALUES (v_tenant, 'user', v_tok.user_id, 'auth.password_reset', 'user', v_tok.user_id);
END $$;

-- -----------------------------------------------------------------------------
-- Change password (signed-in user; also completes a temporary password).
-- The API verifies the current password against the hash from the lookup,
-- then calls auth_change_password, which signs out every other session and
-- opens a fresh one.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sys.auth_password_lookup(p_user_id uuid)
RETURNS TABLE (password_hash text, must_change_password boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT u.password_hash, u.must_change_password
    FROM core.users u
    WHERE u.id = p_user_id AND u.status = 'active' AND u.archived_at IS NULL
$$;

CREATE OR REPLACE FUNCTION sys.auth_change_password(
    p_user_id       uuid,
    p_password_hash text,
    p_token_hash    bytea,
    p_expires_at    timestamptz,
    p_ip            inet,
    p_user_agent    text
)
RETURNS SETOF core.user_claims_type
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_user   core.users%ROWTYPE;
    v_family uuid := uuidv7();
BEGIN
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;
    SELECT * INTO v_user FROM core.users WHERE id = p_user_id AND status = 'active' AND archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid session' USING ERRCODE = 'DC401';
    END IF;

    UPDATE core.users
       SET password_hash = p_password_hash, password_changed_at = now(),
           must_change_password = false, password_expires_at = NULL,
           failed_login_count = 0, locked_until = NULL
     WHERE id = p_user_id;

    PERFORM core.end_sessions(p_user_id, 'password_changed');
    INSERT INTO core.refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent)
    VALUES (v_user.tenant_id, p_user_id, v_family, p_token_hash, p_expires_at, p_ip, left(p_user_agent, 300));

    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, ip, data)
    VALUES (v_user.tenant_id, 'user', p_user_id, 'auth.password_changed', 'user', p_user_id, p_ip,
            jsonb_build_object('wasTemporary', v_user.must_change_password));

    RETURN QUERY SELECT * FROM core.user_claims(p_user_id, v_family);
END $$;

COMMIT;
