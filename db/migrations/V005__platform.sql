-- =============================================================================
-- V005 — Platform administration realm (separate from restaurant staff).
-- Platform admins always use MFA (TOTP); the secret is encrypted by the API
-- (AES-256-GCM) before it reaches the database.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '005') THEN
        RAISE EXCEPTION 'Migration V005 is already applied';
    END IF;
END $$;

CREATE TABLE core.platform_admins (
    id                 uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    email              text        NOT NULL UNIQUE CHECK (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    full_name          text        NOT NULL,
    password_hash      text        NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
    mfa_secret_enc     text        NOT NULL,                -- base64(iv|tag|ciphertext)
    status             text        NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
    failed_login_count int         NOT NULL DEFAULT 0,
    locked_until       timestamptz,
    last_login_at      timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE core.platform_sessions (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    admin_id    uuid        NOT NULL REFERENCES core.platform_admins (id),
    token_hash  bytea       NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    expires_at  timestamptz NOT NULL,
    revoked_at  timestamptz,
    ip          inet,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Platform context (set by the API from a verified platform token).
CREATE FUNCTION core.ctx_platform_admin_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.platform_admin_id', true), '')::uuid $$;

-- `plat` functions are owned by dinecore_owner (they must see every tenant).
CREATE SCHEMA plat;
REVOKE ALL ON SCHEMA plat FROM PUBLIC;
GRANT USAGE ON SCHEMA plat TO dinecore_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA plat GRANT EXECUTE ON FUNCTIONS TO dinecore_app;

-- No grants to dinecore_exec: tenant code can never touch the platform realm.
ALTER TABLE core.platform_admins   ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.platform_sessions ENABLE ROW LEVEL SECURITY;

INSERT INTO meta.schema_migrations (version, name) VALUES ('005', 'platform');
COMMIT;
