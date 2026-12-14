-- =============================================================================
-- V021 — Leave. Staff ask for days off from their phone; a manager approves.
-- Approved leave feeds payroll:
--   paid / sick leave   daily & hourly staff are paid for those days
--   unpaid leave        a monthly salary loses those days
-- Payslips keep the leave lines.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '021') THEN
        RAISE EXCEPTION 'Migration V021 is already applied';
    END IF;
END $$;

CREATE TABLE core.staff_leave (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    user_id     uuid        NOT NULL REFERENCES core.users (id),
    kind        text        NOT NULL CHECK (kind IN ('paid', 'unpaid', 'sick')),
    start_date  date        NOT NULL,
    end_date    date        NOT NULL,
    note        text        CHECK (length(note) <= 200),
    status      text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    created_by  uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    decided_by  uuid,
    decided_at  timestamptz,
    decision_note text      CHECK (length(decision_note) <= 200),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id),
    CHECK (end_date >= start_date AND end_date - start_date <= 90)
);
CREATE INDEX staff_leave_user_idx ON core.staff_leave (user_id, start_date);
CREATE INDEX staff_leave_branch_idx ON core.staff_leave (tenant_id, branch_id, status, start_date);
CREATE TRIGGER staff_leave_touch BEFORE UPDATE ON core.staff_leave FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

GRANT SELECT, INSERT, UPDATE ON core.staff_leave TO dinecore_exec;
ALTER TABLE core.staff_leave ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.staff_leave TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

ALTER TABLE core.pay_slips
    ADD COLUMN paid_leave_days   int           NOT NULL DEFAULT 0,
    ADD COLUMN unpaid_leave_days int           NOT NULL DEFAULT 0,
    ADD COLUMN leave_pay         numeric(12,2) NOT NULL DEFAULT 0,
    ADD COLUMN leave_deduction   numeric(12,2) NOT NULL DEFAULT 0;

INSERT INTO meta.schema_migrations (version, name) VALUES ('021', 'leave');
COMMIT;
