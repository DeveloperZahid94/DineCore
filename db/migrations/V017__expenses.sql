-- =============================================================================
-- V017 — Expense tracker. Each branch records what it spends: paid now in cash
-- (or bank / card / wallet), partly paid, or bought on credit from a supplier
-- and settled later. Money paid to a supplier up front is an advance, which is
-- used up against later bills from that supplier.
--
--   expense_categories  tenant-wide names (Groceries, Gas, Rent…)
--   suppliers           tenant-wide; balances are worked out per branch
--   expenses            what was bought; amount owed = amount − live payments
--   expense_payments    append-only money movements; a mistake is voided with
--                       a reason, never edited or deleted
--       kind 'payment'  against one expense (method 'advance' = paid from the
--                       supplier's advance)
--       kind 'advance'  money given to a supplier ahead of any bill
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '017') THEN
        RAISE EXCEPTION 'Migration V017 is already applied';
    END IF;
END $$;

CREATE TABLE core.expense_categories (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL REFERENCES core.tenants (id),
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX expense_categories_name_uq ON core.expense_categories (tenant_id, lower(name));

CREATE TABLE core.suppliers (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL REFERENCES core.tenants (id),
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    phone       text        CHECK (length(phone) <= 30),
    note        text        CHECK (length(note) <= 300),
    archived_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX suppliers_name_uq ON core.suppliers (tenant_id, lower(name)) WHERE archived_at IS NULL;
CREATE TRIGGER suppliers_touch BEFORE UPDATE ON core.suppliers FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.expenses (
    id              uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid          NOT NULL,
    branch_id       uuid          NOT NULL,
    category_id     uuid          NOT NULL,
    supplier_id     uuid,
    expense_date    date          NOT NULL,
    description     text          CHECK (length(description) <= 300),
    reference       text          CHECK (length(reference) <= 60),      -- supplier invoice / receipt number
    amount          numeric(12,2) NOT NULL CHECK (amount > 0),
    due_date        date,
    idempotency_key uuid          NOT NULL,
    created_by      uuid          NOT NULL,
    created_at      timestamptz   NOT NULL DEFAULT now(),
    updated_at      timestamptz   NOT NULL DEFAULT now(),
    voided_at       timestamptz,
    voided_by       uuid,
    void_reason     text          CHECK (length(void_reason) <= 300),
    version         int           NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),                                 -- double taps => one expense
    FOREIGN KEY (tenant_id, branch_id)   REFERENCES core.branches (tenant_id, id),
    FOREIGN KEY (tenant_id, category_id) REFERENCES core.expense_categories (tenant_id, id),
    FOREIGN KEY (tenant_id, supplier_id) REFERENCES core.suppliers (tenant_id, id),
    CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX expenses_branch_date_idx ON core.expenses (tenant_id, branch_id, expense_date DESC, created_at DESC);
CREATE INDEX expenses_supplier_idx ON core.expenses (supplier_id) WHERE supplier_id IS NOT NULL;
CREATE TRIGGER expenses_touch BEFORE UPDATE ON core.expenses FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.expense_payments (
    id              uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid          NOT NULL,
    branch_id       uuid          NOT NULL,
    kind            text          NOT NULL CHECK (kind IN ('payment', 'advance')),
    expense_id      uuid,
    supplier_id     uuid,
    method          text          NOT NULL CHECK (method IN ('cash', 'bank', 'card', 'wallet', 'advance')),
    amount          numeric(12,2) NOT NULL CHECK (amount > 0),
    paid_on         date          NOT NULL,
    note            text          CHECK (length(note) <= 200),
    idempotency_key uuid          NOT NULL,
    created_by      uuid          NOT NULL,
    created_at      timestamptz   NOT NULL DEFAULT now(),
    voided_at       timestamptz,
    voided_by       uuid,
    void_reason     text          CHECK (length(void_reason) <= 300),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, branch_id)   REFERENCES core.branches (tenant_id, id),
    FOREIGN KEY (tenant_id, expense_id)  REFERENCES core.expenses (tenant_id, id),
    FOREIGN KEY (tenant_id, supplier_id) REFERENCES core.suppliers (tenant_id, id),
    CHECK (kind <> 'payment' OR expense_id IS NOT NULL),
    CHECK (kind <> 'advance' OR (expense_id IS NULL AND supplier_id IS NOT NULL AND method <> 'advance')),
    CHECK (method <> 'advance' OR supplier_id IS NOT NULL),
    CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX expense_payments_expense_idx ON core.expense_payments (expense_id) WHERE expense_id IS NOT NULL;
CREATE INDEX expense_payments_supplier_idx ON core.expense_payments (supplier_id, branch_id) WHERE supplier_id IS NOT NULL;
CREATE INDEX expense_payments_branch_day_idx ON core.expense_payments (tenant_id, branch_id, paid_on);

-- Payments are a ledger: only the void columns may ever change.
CREATE FUNCTION core.tg_expense_payment_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF (NEW.kind, NEW.expense_id, NEW.supplier_id, NEW.method, NEW.amount, NEW.paid_on, NEW.note, NEW.branch_id,
        NEW.created_by, NEW.created_at, NEW.idempotency_key)
       IS DISTINCT FROM (OLD.kind, OLD.expense_id, OLD.supplier_id, OLD.method, OLD.amount, OLD.paid_on, OLD.note, OLD.branch_id,
        OLD.created_by, OLD.created_at, OLD.idempotency_key)
       OR OLD.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'Expense payments cannot be changed; void and record again' USING ERRCODE = 'DC409', HINT = 'immutable';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER expense_payments_immutable BEFORE UPDATE ON core.expense_payments
    FOR EACH ROW EXECUTE FUNCTION core.tg_expense_payment_immutable();

GRANT SELECT, INSERT ON core.expense_categories TO dinecore_exec;
GRANT SELECT, INSERT, UPDATE ON core.suppliers, core.expenses, core.expense_payments TO dinecore_exec;

ALTER TABLE core.expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.expense_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.expense_categories TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.suppliers TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.expenses TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.expense_payments TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('017', 'expenses');
COMMIT;
