-- =============================================================================
-- V037 — Paying online from the table: the guest scans the restaurant's payment
-- QR (Google Pay, JazzCash, Raast…) in their own app, then says "I've paid";
-- a cashier checks the money arrived and confirms it (or says it did not).
--
--   core.pay_options      what guests may pay with: the name they see, account title
--                         and number, the QR picture to scan, short instructions, and
--                         the money account the money lands in (bank or wallet)
--   tables.online_pay_allowed   per table, like split bills and games
--   core.payment_claims   "I've paid" from a guest: pending until staff confirm it
--                         (then it is an ordinary payment into that account) or reject it
--
-- Nothing is marked paid on the guest's word: DineCore cannot see the bank account,
-- so a person confirms every online payment.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE core.pay_options (
    id             uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id      uuid        NOT NULL REFERENCES core.tenants (id),
    branch_id      uuid,                                                -- NULL: every branch
    account_id     uuid        NOT NULL,                                -- where the money lands
    label          text        NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 40),   -- "Google Pay", "JazzCash"
    account_title  text        CHECK (length(account_title) <= 80),
    account_number text        CHECK (length(account_number) <= 60),   -- IBAN, wallet number, UPI ID…
    qr_url         text        CHECK (length(qr_url) <= 500),          -- the picture guests scan
    instructions   text        CHECK (length(instructions) <= 300),
    sort_order     int         NOT NULL DEFAULT 0,
    is_active      boolean     NOT NULL DEFAULT true,
    archived_at    timestamptz,
    created_by     uuid,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    version        int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id)  REFERENCES core.branches (tenant_id, id),
    FOREIGN KEY (tenant_id, account_id) REFERENCES core.money_accounts (tenant_id, id),
    CHECK (account_number IS NOT NULL OR qr_url IS NOT NULL)          -- something to pay to
);
CREATE INDEX pay_options_tenant_idx ON core.pay_options (tenant_id, branch_id) WHERE archived_at IS NULL;
CREATE TRIGGER pay_options_touch BEFORE UPDATE ON core.pay_options FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

ALTER TABLE core.tables ADD COLUMN online_pay_allowed boolean NOT NULL DEFAULT false;

CREATE TABLE core.payment_claims (
    id            uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id     uuid          NOT NULL REFERENCES core.tenants (id),
    branch_id     uuid          NOT NULL,
    session_id    uuid          NOT NULL REFERENCES core.table_sessions (id),
    bill_id       uuid          NOT NULL REFERENCES core.bills (id),
    split_part_id uuid          REFERENCES core.bill_split_parts (id),  -- paying one share of a split bill
    guest_id      uuid          REFERENCES core.session_guests (id),
    option_id     uuid          NOT NULL,
    amount        numeric(12,2) NOT NULL CHECK (amount > 0),
    reference     text          CHECK (length(reference) <= 60),       -- the transaction id the guest typed
    status        text          NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'withdrawn')),
    payment_id    uuid          REFERENCES core.payments (id),
    decided_by    uuid,
    decided_at    timestamptz,
    reject_reason text          CHECK (length(reject_reason) <= 200),
    created_at    timestamptz   NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id),
    FOREIGN KEY (tenant_id, option_id) REFERENCES core.pay_options (tenant_id, id),
    CHECK ((status = 'confirmed') = (payment_id IS NOT NULL)),
    CHECK ((status = 'rejected') = (reject_reason IS NOT NULL))
);
-- One claim at a time for a bill (or one share of it).
CREATE UNIQUE INDEX payment_claims_one_pending ON core.payment_claims (bill_id, coalesce(split_part_id, bill_id)) WHERE status = 'pending';
CREATE INDEX payment_claims_branch_idx ON core.payment_claims (branch_id, status, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON core.pay_options, core.payment_claims TO dinecore_exec;
ALTER TABLE core.pay_options    ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.payment_claims ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.pay_options TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());
CREATE POLICY tenant_isolation ON core.payment_claims TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('037', 'online_payment');
COMMIT;
