-- =============================================================================
-- sys.* staff invitation acceptance (pre-authentication).
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Show who/where the invite is for (accept page). No row => invalid/expired.
CREATE OR REPLACE FUNCTION sys.auth_invite_preview(p_token_hash bytea)
RETURNS TABLE (email text, full_name text, tenant_name text, role_name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT u.email, u.full_name, t.name, r.name
    FROM core.user_invitations i
    JOIN core.users u   ON u.id = i.user_id
    JOIN core.tenants t ON t.id = u.tenant_id
    JOIN core.roles r   ON r.code = u.role_code
    WHERE i.token_hash = p_token_hash
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
      AND u.status = 'invited' AND u.archived_at IS NULL
$$;

-- Accept: set the password, activate the account. Returns the user id.
CREATE OR REPLACE FUNCTION sys.auth_accept_invite(p_token_hash bytea, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_inv  core.user_invitations%ROWTYPE;
    v_user core.users%ROWTYPE;
BEGIN
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;

    SELECT * INTO v_inv FROM core.user_invitations WHERE token_hash = p_token_hash FOR UPDATE;
    IF NOT FOUND OR v_inv.accepted_at IS NOT NULL OR v_inv.revoked_at IS NOT NULL OR v_inv.expires_at <= now() THEN
        RAISE EXCEPTION 'This invitation is invalid or has expired' USING ERRCODE = 'DC400', HINT = 'invite_invalid';
    END IF;

    SELECT * INTO v_user FROM core.users WHERE id = v_inv.user_id FOR UPDATE;
    IF v_user.status <> 'invited' OR v_user.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'This invitation is invalid or has expired' USING ERRCODE = 'DC400', HINT = 'invite_invalid';
    END IF;

    UPDATE core.user_invitations SET accepted_at = now() WHERE id = v_inv.id;
    UPDATE core.users
       SET password_hash = p_password_hash, status = 'active', password_changed_at = now()
     WHERE id = v_user.id;

    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id)
    VALUES (v_user.tenant_id, 'user', v_user.id, 'staff.invite_accepted', 'user', v_user.id);
    RETURN v_user.id;
END $$;

COMMIT;
