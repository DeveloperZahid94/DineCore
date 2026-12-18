-- =============================================================================
-- V032 — Money accounts: where money actually is (cash drawer, bank, card machine,
-- mobile wallet), so every rupee in or out says which account it touched.
--
--   core.money_accounts    the restaurant's accounts; optional branch (NULL = shared),
--                          opening balance as of an opening date
--   core.account_transfers moving money between accounts (cash banked, float topped up)
--   payments.account_id         the account a guest's payment went into
--   expense_payments.account_id the account an expense, supplier advance or salary was paid
--                               from (NULL only when paid from a supplier advance: no money moved)
--   pay_runs.account_id         the account salaries were paid from
--
-- Existing records are filed under accounts made from the method they used ("Cash", "Bank",
-- "Card", "Wallet"; per branch when a restaurant has several), so every total stays the same.
-- Guest payments may now also be bank / card / wallet (method = the account's kind).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE core.money_accounts (
    id              uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid          NOT NULL REFERENCES core.tenants (id),
    branch_id       uuid,                                              -- NULL: every branch uses it
    name            text          NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
    kind            text          NOT NULL CHECK (kind IN ('cash', 'bank', 'card', 'wallet')),
    number          text          CHECK (length(number) <= 60),        -- account / IBAN / wallet number
    opening_balance numeric(12,2) NOT NULL DEFAULT 0,
    opening_date    date          NOT NULL,
    archived_at     timestamptz,
    created_by      uuid,
    created_at      timestamptz   NOT NULL DEFAULT now(),
    updated_at      timestamptz   NOT NULL DEFAULT now(),
    version         int           NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE UNIQUE INDEX money_accounts_name_uq ON core.money_accounts (tenant_id, lower(btrim(name))) WHERE archived_at IS NULL;
CREATE INDEX money_accounts_branch_idx ON core.money_accounts (tenant_id, branch_id);
CREATE TRIGGER money_accounts_touch BEFORE UPDATE ON core.money_accounts FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.account_transfers (
    id              uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid          NOT NULL,
    from_account_id uuid          NOT NULL,
    to_account_id   uuid          NOT NULL,
    amount          numeric(12,2) NOT NULL CHECK (amount > 0),
    transfer_date   date          NOT NULL,
    note            text          CHECK (length(note) <= 200),
    idempotency_key uuid          NOT NULL,
    created_by      uuid          NOT NULL,
    created_at      timestamptz   NOT NULL DEFAULT now(),
    voided_at       timestamptz,
    voided_by       uuid,
    void_reason     text          CHECK (length(void_reason) <= 300),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, from_account_id) REFERENCES core.money_accounts (tenant_id, id),
    FOREIGN KEY (tenant_id, to_account_id)   REFERENCES core.money_accounts (tenant_id, id),
    CHECK (from_account_id <> to_account_id),
    CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX account_transfers_from_idx ON core.account_transfers (from_account_id, transfer_date);
CREATE INDEX account_transfers_to_idx ON core.account_transfers (to_account_id, transfer_date);

-- A transfer is history: only voiding may change it.
CREATE FUNCTION core.tg_account_transfer_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Transfers cannot be deleted; void them' USING ERRCODE = 'DC403';
    END IF;
    IF (NEW.from_account_id, NEW.to_account_id, NEW.amount, NEW.transfer_date, NEW.note, NEW.idempotency_key, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.from_account_id, OLD.to_account_id, OLD.amount, OLD.transfer_date, OLD.note, OLD.idempotency_key, OLD.created_by, OLD.created_at)
       OR OLD.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'Transfers cannot be changed; void and record again' USING ERRCODE = 'DC409', HINT = 'immutable';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER account_transfers_immutable BEFORE UPDATE OR DELETE ON core.account_transfers
    FOR EACH ROW EXECUTE FUNCTION core.tg_account_transfer_immutable();

-- ---------------------------------------------------------------- accounts on money rows
ALTER TABLE core.payments ADD COLUMN account_id uuid;
ALTER TABLE core.payments ADD CONSTRAINT payments_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES core.money_accounts (tenant_id, id);
ALTER TABLE core.payments DROP CONSTRAINT payments_method_check;
ALTER TABLE core.payments ADD CONSTRAINT payments_method_check CHECK (method IN ('cash', 'bank', 'card', 'wallet'));
ALTER TABLE core.expense_payments ADD COLUMN account_id uuid;
ALTER TABLE core.expense_payments ADD CONSTRAINT expense_payments_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES core.money_accounts (tenant_id, id);
ALTER TABLE core.pay_runs ADD COLUMN account_id uuid;
ALTER TABLE core.pay_runs ADD CONSTRAINT pay_runs_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES core.money_accounts (tenant_id, id);
CREATE INDEX payments_account_idx ON core.payments (account_id, recorded_at) WHERE status = 'completed';
CREATE INDEX expense_payments_account_idx ON core.expense_payments (account_id, paid_on) WHERE voided_at IS NULL;

-- ---------------------------------------------------------------- file existing records
-- One account per (restaurant, branch, method) ever used, plus a cash drawer for every branch.
CREATE TEMP TABLE used ON COMMIT DROP AS
SELECT DISTINCT tenant_id, branch_id, method FROM (
    SELECT tenant_id, branch_id, method FROM core.payments
    UNION SELECT tenant_id, branch_id, method FROM core.expense_payments WHERE method <> 'advance'
    UNION SELECT tenant_id, branch_id, pay_method FROM core.pay_runs WHERE pay_method IS NOT NULL
    UNION SELECT tenant_id, id, 'cash' FROM core.branches WHERE archived_at IS NULL
) x;

INSERT INTO core.money_accounts (tenant_id, branch_id, name, kind, opening_date)
SELECT u.tenant_id, u.branch_id,
       initcap(u.method) || CASE WHEN (SELECT count(*) FROM core.branches b2 WHERE b2.tenant_id = u.tenant_id) > 1
                                 THEN ' · ' || left(b.name, 50) ELSE '' END,
       u.method, (b.created_at AT TIME ZONE b.timezone)::date
  FROM used u JOIN core.branches b ON b.id = u.branch_id
 ORDER BY u.tenant_id, b.created_at, u.method;

ALTER TABLE core.payments DISABLE TRIGGER payments_guard;
UPDATE core.payments p SET account_id = a.id
  FROM core.money_accounts a WHERE a.tenant_id = p.tenant_id AND a.branch_id = p.branch_id AND a.kind = p.method;
ALTER TABLE core.payments ENABLE TRIGGER payments_guard;

ALTER TABLE core.expense_payments DISABLE TRIGGER expense_payments_immutable;
UPDATE core.expense_payments p SET account_id = a.id
  FROM core.money_accounts a WHERE p.method <> 'advance' AND a.tenant_id = p.tenant_id AND a.branch_id = p.branch_id AND a.kind = p.method;
ALTER TABLE core.expense_payments ENABLE TRIGGER expense_payments_immutable;

UPDATE core.pay_runs r SET account_id = a.id
  FROM core.money_accounts a WHERE r.pay_method IS NOT NULL AND a.tenant_id = r.tenant_id AND a.branch_id = r.branch_id AND a.kind = r.pay_method;

-- From now on every money row names its account (a supplier-advance payment moves no money).
ALTER TABLE core.payments ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE core.expense_payments ADD CONSTRAINT expense_payments_account_needed CHECK ((method = 'advance') = (account_id IS NULL));

-- The account is part of the record: as unchangeable as the amount.
CREATE OR REPLACE FUNCTION core.tg_payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Payments cannot be deleted' USING ERRCODE = 'DC403';
    END IF;
    IF (NEW.amount, NEW.tendered, NEW.change_due, NEW.bill_id, NEW.recorded_by, NEW.recorded_at, NEW.idempotency_key, NEW.account_id, NEW.method)
       IS DISTINCT FROM (OLD.amount, OLD.tendered, OLD.change_due, OLD.bill_id, OLD.recorded_by, OLD.recorded_at, OLD.idempotency_key, OLD.account_id, OLD.method)
       OR NOT (OLD.status = 'completed' AND NEW.status = 'reversed') THEN
        RAISE EXCEPTION 'Payments are immutable; use a reversal' USING ERRCODE = 'DC403';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION core.tg_expense_payment_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF (NEW.kind, NEW.expense_id, NEW.supplier_id, NEW.method, NEW.amount, NEW.paid_on, NEW.note, NEW.branch_id,
        NEW.created_by, NEW.created_at, NEW.idempotency_key, NEW.account_id)
       IS DISTINCT FROM (OLD.kind, OLD.expense_id, OLD.supplier_id, OLD.method, OLD.amount, OLD.paid_on, OLD.note, OLD.branch_id,
        OLD.created_by, OLD.created_at, OLD.idempotency_key, OLD.account_id)
       OR OLD.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'Expense payments cannot be changed; void and record again' USING ERRCODE = 'DC409', HINT = 'immutable';
    END IF;
    RETURN NEW;
END $$;

-- ---------------------------------------------------------------- access
GRANT SELECT, INSERT, UPDATE ON core.money_accounts, core.account_transfers TO dinecore_exec;
ALTER TABLE core.money_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.account_transfers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.money_accounts TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.account_transfers TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('032', 'money_accounts');

COMMIT;
