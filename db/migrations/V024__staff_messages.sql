-- =============================================================================
-- V024 — Messages to staff, and paid leave earned through the year.
--
--   staff_messages        from an owner / manager to everyone at a branch
--                         (to_user NULL) or to one person.
--   staff_message_reads   who has read which message ("Got it").
--   staff_pay.paid_leave_per_year   paid leave days earned over a year
--                         (built up evenly; shown on each person's dashboard).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '024') THEN
        RAISE EXCEPTION 'Migration V024 is already applied';
    END IF;
END $$;

CREATE TABLE core.staff_messages (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    from_user   uuid        NOT NULL REFERENCES core.users (id),
    to_user     uuid        REFERENCES core.users (id),          -- NULL = everyone at the branch
    body        text        NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
    created_at  timestamptz NOT NULL DEFAULT now(),
    deleted_at  timestamptz,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE INDEX staff_messages_branch_idx ON core.staff_messages (tenant_id, branch_id, created_at DESC);
CREATE INDEX staff_messages_to_idx ON core.staff_messages (to_user, created_at DESC) WHERE to_user IS NOT NULL;

CREATE TABLE core.staff_message_reads (
    message_id  uuid        NOT NULL,
    tenant_id   uuid        NOT NULL,
    user_id     uuid        NOT NULL REFERENCES core.users (id),
    read_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, user_id),
    FOREIGN KEY (tenant_id, message_id) REFERENCES core.staff_messages (tenant_id, id)
);

GRANT SELECT, INSERT, UPDATE ON core.staff_messages TO dinecore_exec;
GRANT SELECT, INSERT ON core.staff_message_reads TO dinecore_exec;
ALTER TABLE core.staff_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.staff_message_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.staff_messages TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.staff_message_reads TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

ALTER TABLE core.staff_pay ADD COLUMN paid_leave_per_year numeric(4,1) NOT NULL DEFAULT 0
    CHECK (paid_leave_per_year BETWEEN 0 AND 60);

INSERT INTO meta.schema_migrations (version, name) VALUES ('024', 'staff_messages');
COMMIT;
