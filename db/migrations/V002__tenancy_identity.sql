-- =============================================================================
-- V002 — Tenancy & identity: plans, tenants, branches, roles, permissions,
-- users, branch assignments, refresh tokens, password resets, audit log.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '002') THEN
        RAISE EXCEPTION 'Migration V002 is already applied';
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Global reference data (not tenant-owned)
-- -----------------------------------------------------------------------------
CREATE TABLE core.subscription_plans (
    id              uuid          PRIMARY KEY DEFAULT uuidv7(),
    code            text          NOT NULL UNIQUE,
    name            text          NOT NULL,
    max_branches    int           NOT NULL CHECK (max_branches > 0),
    max_tables      int           NOT NULL CHECK (max_tables > 0),
    max_staff       int           NOT NULL CHECK (max_staff > 0),
    price_monthly   numeric(12,2) NOT NULL DEFAULT 0 CHECK (price_monthly >= 0),
    is_active       boolean       NOT NULL DEFAULT true,
    created_at      timestamptz   NOT NULL DEFAULT now()
);

CREATE TABLE core.permissions (
    code        text PRIMARY KEY CHECK (code ~ '^[a-z_]+\.[a-z_]+$'),
    module      text NOT NULL,
    description text NOT NULL
);

CREATE TABLE core.roles (
    code        text PRIMARY KEY CHECK (code ~ '^[a-z_]+$'),
    name        text NOT NULL,
    description text NOT NULL,
    rank        int  NOT NULL            -- lower = more powerful; a user may only manage roles ranked below their own
);

CREATE TABLE core.role_permissions (
    role_code       text NOT NULL REFERENCES core.roles (code) ON DELETE CASCADE,
    permission_code text NOT NULL REFERENCES core.permissions (code) ON DELETE CASCADE,
    PRIMARY KEY (role_code, permission_code)
);

-- -----------------------------------------------------------------------------
-- Tenants (one tenant = one restaurant business)
-- -----------------------------------------------------------------------------
CREATE TABLE core.tenants (
    id              uuid        PRIMARY KEY DEFAULT uuidv7(),
    name            text        NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
    slug            text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$'),
    status          text        NOT NULL DEFAULT 'active'
                                CHECK (status IN ('active', 'suspended', 'closed')),
    plan_id         uuid        NOT NULL REFERENCES core.subscription_plans (id),
    plan_expires_at timestamptz,
    currency        char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    locale          text        NOT NULL DEFAULT 'en',
    logo_url        text,
    brand_color     text        CHECK (brand_color ~ '^#[0-9a-fA-F]{6}$'),
    settings        jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         int         NOT NULL DEFAULT 1
);
CREATE TRIGGER tenants_touch BEFORE UPDATE ON core.tenants
    FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

-- -----------------------------------------------------------------------------
-- Branches
-- -----------------------------------------------------------------------------
CREATE TABLE core.branches (
    id              uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid        NOT NULL REFERENCES core.tenants (id),
    name            text        NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
    phone           text,
    address_line    text,
    city            text,
    country         char(2)     CHECK (country ~ '^[A-Z]{2}$'),
    timezone        text        NOT NULL DEFAULT 'UTC',
    tax_inclusive   boolean     NOT NULL DEFAULT false,
    opening_hours   jsonb       NOT NULL DEFAULT '{}'::jsonb,
    is_active       boolean     NOT NULL DEFAULT true,
    archived_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id)                                   -- target for composite FKs
);
CREATE UNIQUE INDEX branches_name_uq ON core.branches (tenant_id, lower(name)) WHERE archived_at IS NULL;
CREATE TRIGGER branches_touch BEFORE UPDATE ON core.branches
    FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

-- -----------------------------------------------------------------------------
-- Users (restaurant staff). One user belongs to exactly one tenant.
-- Platform administrators live in a separate realm (later migration).
-- -----------------------------------------------------------------------------
CREATE TABLE core.users (
    id                  uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id           uuid        NOT NULL REFERENCES core.tenants (id),
    email               text        NOT NULL CHECK (email = lower(email) AND length(email) <= 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    password_hash       text,                                -- NULL while invited
    full_name           text        NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
    phone               text,
    role_code           text        NOT NULL REFERENCES core.roles (code),
    status              text        NOT NULL DEFAULT 'active'
                                    CHECK (status IN ('invited', 'active', 'disabled')),
    failed_login_count  int         NOT NULL DEFAULT 0,
    locked_until        timestamptz,
    last_login_at       timestamptz,
    password_changed_at timestamptz,
    archived_at         timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    version             int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    CHECK (status = 'invited' OR password_hash IS NOT NULL)
);
CREATE UNIQUE INDEX users_email_uq ON core.users (email) WHERE archived_at IS NULL;
CREATE INDEX users_tenant_idx ON core.users (tenant_id) WHERE archived_at IS NULL;
CREATE TRIGGER users_touch BEFORE UPDATE ON core.users
    FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.user_branch_assignments (
    tenant_id   uuid        NOT NULL,
    user_id     uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, branch_id),
    FOREIGN KEY (tenant_id, user_id)   REFERENCES core.users (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE INDEX uba_branch_idx ON core.user_branch_assignments (tenant_id, branch_id);

-- -----------------------------------------------------------------------------
-- Sessions & credentials. Only SHA-256 hashes of tokens are stored.
-- -----------------------------------------------------------------------------
CREATE TABLE core.refresh_tokens (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    user_id     uuid        NOT NULL,
    family_id   uuid        NOT NULL,                       -- one login = one family; reuse revokes the family
    token_hash  bytea       NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    expires_at  timestamptz NOT NULL,
    revoked_at  timestamptz,
    revoked_reason text,
    replaced_by uuid,
    ip          inet,
    user_agent  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, user_id) REFERENCES core.users (tenant_id, id)
);
CREATE INDEX refresh_tokens_family_idx ON core.refresh_tokens (family_id) WHERE revoked_at IS NULL;
CREATE INDEX refresh_tokens_user_idx   ON core.refresh_tokens (user_id)   WHERE revoked_at IS NULL;

CREATE TABLE core.password_reset_tokens (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    user_id     uuid        NOT NULL REFERENCES core.users (id),
    token_hash  bytea       NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX prt_user_idx ON core.password_reset_tokens (user_id) WHERE used_at IS NULL;

-- -----------------------------------------------------------------------------
-- Audit log — append-only (enforced by trigger, even for the owner).
-- -----------------------------------------------------------------------------
CREATE TABLE core.audit_logs (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        REFERENCES core.tenants (id),
    branch_id   uuid,
    actor_type  text        NOT NULL CHECK (actor_type IN ('user', 'platform_admin', 'customer', 'device', 'system')),
    actor_id    uuid,
    action      text        NOT NULL,                       -- e.g. 'branch.created'
    entity_type text        NOT NULL,
    entity_id   uuid,
    data        jsonb       NOT NULL DEFAULT '{}'::jsonb,
    ip          inet,
    request_id  text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_tenant_time_idx ON core.audit_logs (tenant_id, created_at DESC);
CREATE INDEX audit_entity_idx      ON core.audit_logs (tenant_id, entity_type, entity_id);
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON core.audit_logs
    FOR EACH ROW EXECUTE FUNCTION core.tg_append_only();

-- -----------------------------------------------------------------------------
-- Claims carried in the access token (returned by login / refresh).
-- -----------------------------------------------------------------------------
CREATE TYPE core.user_claims_type AS (
    user_id       uuid,
    tenant_id     uuid,
    email         text,
    full_name     text,
    role_code     text,
    permissions   text[],
    all_branches  boolean,
    branch_ids    uuid[],
    tenant_name   text,
    tenant_status text
);

-- -----------------------------------------------------------------------------
-- Privileges for dinecore_exec (owner of the `app` functions).
-- No DELETE anywhere: the application only soft-deletes / archives.
-- -----------------------------------------------------------------------------
GRANT SELECT ON core.subscription_plans, core.permissions, core.roles, core.role_permissions TO dinecore_exec;
GRANT SELECT, UPDATE                ON core.tenants   TO dinecore_exec;
GRANT SELECT, INSERT, UPDATE        ON core.branches, core.users, core.user_branch_assignments TO dinecore_exec;
GRANT DELETE                        ON core.user_branch_assignments TO dinecore_exec;  -- un-assigning is not history
GRANT SELECT, INSERT                ON core.audit_logs TO dinecore_exec;

-- -----------------------------------------------------------------------------
-- Row-Level Security. Applies to dinecore_exec (tenant `app` functions).
-- The table owner (sys functions) is not subject to it by design; sys
-- functions are few, reviewed, and scope every query explicitly.
-- -----------------------------------------------------------------------------
ALTER TABLE core.tenants                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.branches                ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.users                   ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.user_branch_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.refresh_tokens          ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.password_reset_tokens   ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.audit_logs              ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON core.tenants TO dinecore_exec
    USING (id = core.ctx_tenant_id()) WITH CHECK (id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.branches TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.users TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.user_branch_assignments TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.audit_logs TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
-- refresh_tokens / password_reset_tokens: no policy for dinecore_exec => no rows visible.

INSERT INTO meta.schema_migrations (version, name) VALUES ('002', 'tenancy_identity');
COMMIT;
