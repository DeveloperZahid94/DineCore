-- =============================================================================
-- V016 — Split bills.
--   * tables.split_bill_allowed: set per table (off by default). Only these
--     tables offer guests a split and let the cashier split the bill.
--   * table_sessions.split_preference: what the guests asked for with the bill
--     request ({"mode":"equal","parts":3} or {"mode":"by_guest"}).
--   * bill_split_parts: the bill divided into parts that add up to the total
--     exactly; each payment can belong to a part. The bill is paid when every
--     part is paid (the existing sum-of-payments rule).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '016') THEN
        RAISE EXCEPTION 'Migration V016 is already applied';
    END IF;
END $$;

ALTER TABLE core.tables ADD COLUMN split_bill_allowed boolean NOT NULL DEFAULT false;
ALTER TABLE core.table_sessions ADD COLUMN split_preference jsonb
    CHECK (split_preference IS NULL OR split_preference->>'mode' IN ('equal', 'by_guest'));
ALTER TABLE core.bills ADD COLUMN split_mode text CHECK (split_mode IN ('equal', 'by_guest', 'custom'));

CREATE TABLE core.bill_split_parts (
    id         uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id  uuid          NOT NULL,
    bill_id    uuid          NOT NULL,
    part_no    int           NOT NULL CHECK (part_no BETWEEN 1 AND 30),
    label      text          NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
    amount     numeric(12,2) NOT NULL CHECK (amount > 0),
    guest_id   uuid,                                   -- by_guest: the phone this part belongs to
    items      jsonb         NOT NULL DEFAULT '[]',    -- by_guest: what that phone ordered (for display)
    created_at timestamptz   NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (bill_id, part_no),
    FOREIGN KEY (tenant_id, bill_id) REFERENCES core.bills (tenant_id, id)
);
ALTER TABLE core.payments ADD COLUMN split_part_id uuid;
ALTER TABLE core.payments ADD CONSTRAINT payments_split_part_fk
    FOREIGN KEY (tenant_id, split_part_id) REFERENCES core.bill_split_parts (tenant_id, id);

-- Parts are configuration until money is taken against them (functions refuse
-- to change a split once a payment exists), so they may be replaced.
GRANT SELECT, INSERT, DELETE ON core.bill_split_parts TO dinecore_exec;
ALTER TABLE core.bill_split_parts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.bill_split_parts TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('016', 'split_bills');
COMMIT;
