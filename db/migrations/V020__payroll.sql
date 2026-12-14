-- =============================================================================
-- V020 — Payroll. Monthly pay per branch, worked out from shifts.
--
--   staff_pay        how someone is paid: monthly / hourly / daily rate,
--                    overtime after N hours a day, commission on the sales of
--                    the tables they served, a bonus per 5-star review, and
--                    the branch whose payroll they are on.
--   pay_adjustments  bonus / deduction / salary advance for a month. An
--                    advance is money handed over now: it is recorded as a
--                    "Salaries" expense at once, then taken off that month's pay.
--   pay_runs         one per branch and month: draft -> approved -> paid.
--   pay_slips        frozen when the run is approved (what each person gets).
-- Paying a run records each net amount as a "Salaries" expense.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '020') THEN
        RAISE EXCEPTION 'Migration V020 is already applied';
    END IF;
END $$;

CREATE TABLE core.staff_pay (
    user_id             uuid          NOT NULL PRIMARY KEY REFERENCES core.users (id),
    tenant_id           uuid          NOT NULL,
    branch_id           uuid          NOT NULL,
    pay_type            text          NOT NULL CHECK (pay_type IN ('monthly', 'hourly', 'daily')),
    rate                numeric(12,2) NOT NULL CHECK (rate >= 0),
    overtime_after      numeric(4,1)  CHECK (overtime_after BETWEEN 1 AND 24),     -- hours in a day
    overtime_rate       numeric(12,2) CHECK (overtime_rate >= 0),                  -- per overtime hour
    commission_pct      numeric(5,2)  NOT NULL DEFAULT 0 CHECK (commission_pct BETWEEN 0 AND 50),
    five_star_bonus     numeric(12,2) NOT NULL DEFAULT 0 CHECK (five_star_bonus >= 0),
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    version             int           NOT NULL DEFAULT 1,
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE INDEX staff_pay_branch_idx ON core.staff_pay (tenant_id, branch_id);
CREATE TRIGGER staff_pay_touch BEFORE UPDATE ON core.staff_pay FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.pay_runs (
    id          uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid          NOT NULL,
    branch_id   uuid          NOT NULL,
    period      date          NOT NULL CHECK (extract(day FROM period) = 1),          -- first day of the month
    status      text          NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'paid')),
    approved_by uuid          NOT NULL,
    approved_at timestamptz   NOT NULL DEFAULT now(),
    paid_by     uuid,
    paid_at     timestamptz,
    pay_method  text          CHECK (pay_method IN ('cash', 'bank', 'card', 'wallet')),
    paid_on     date,
    version     int           NOT NULL DEFAULT 1,
    updated_at  timestamptz   NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (branch_id, period),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE TRIGGER pay_runs_touch BEFORE UPDATE ON core.pay_runs FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.pay_slips (
    id             uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id      uuid          NOT NULL,
    run_id         uuid          NOT NULL,
    user_id        uuid          NOT NULL REFERENCES core.users (id),
    pay_type       text          NOT NULL,
    rate           numeric(12,2) NOT NULL,
    days           int           NOT NULL,
    hours          numeric(8,2)  NOT NULL,
    overtime_hours numeric(8,2)  NOT NULL,
    base_pay       numeric(12,2) NOT NULL,
    overtime_pay   numeric(12,2) NOT NULL,
    commission     numeric(12,2) NOT NULL,
    rating_bonus   numeric(12,2) NOT NULL,
    bonuses        numeric(12,2) NOT NULL,
    deductions     numeric(12,2) NOT NULL,
    advances       numeric(12,2) NOT NULL,
    gross          numeric(12,2) NOT NULL,
    net            numeric(12,2) NOT NULL CHECK (net >= 0),
    carried        numeric(12,2) NOT NULL DEFAULT 0,     -- deductions/advances larger than the pay
    detail         jsonb         NOT NULL DEFAULT '{}',  -- sales, reviews, adjustment lines
    expense_id     uuid,
    UNIQUE (tenant_id, id),
    UNIQUE (run_id, user_id),
    FOREIGN KEY (tenant_id, run_id) REFERENCES core.pay_runs (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE core.pay_adjustments (
    id          uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid          NOT NULL,
    branch_id   uuid          NOT NULL,
    user_id     uuid          NOT NULL REFERENCES core.users (id),
    period      date          NOT NULL CHECK (extract(day FROM period) = 1),
    kind        text          NOT NULL CHECK (kind IN ('bonus', 'deduction', 'advance')),
    amount      numeric(12,2) NOT NULL CHECK (amount > 0),
    note        text          CHECK (length(note) <= 200),
    expense_id  uuid,                                          -- advances: the money handed over
    idempotency_key uuid      NOT NULL,
    created_by  uuid          NOT NULL,
    created_at  timestamptz   NOT NULL DEFAULT now(),
    voided_at   timestamptz,
    voided_by   uuid,
    void_reason text          CHECK (length(void_reason) <= 300),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE INDEX pay_adjustments_period_idx ON core.pay_adjustments (tenant_id, branch_id, period);

GRANT SELECT, INSERT, UPDATE ON core.staff_pay, core.pay_adjustments TO dinecore_exec;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.pay_runs, core.pay_slips TO dinecore_exec;
ALTER TABLE core.staff_pay ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.pay_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.pay_slips ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.pay_adjustments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.staff_pay TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.pay_runs TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.pay_slips TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.pay_adjustments TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('020', 'payroll');
COMMIT;
