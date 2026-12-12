-- =============================================================================
-- V008 — Restaurant-wide taxes & charges.
--
-- Until now every branch had ONE tax rate and ONE service-charge rate. Real
-- restaurants need several named lines (GST, provincial tax, service charge,
-- packaging fee…), configured once and applied to every bill in every branch.
--
--   core.tax_rules    the restaurant's configuration (editable any time)
--   core.bill_charges what a bill was actually charged (snapshot, append-only),
--                     so later changes never alter an issued bill
--
-- The branch columns tax_rate / service_charge_rate / tax_inclusive stay for
-- history but are no longer used for new bills. Existing settings are copied
-- into rules below so nothing changes for current restaurants.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '008') THEN
        RAISE EXCEPTION 'Migration V008 is already applied';
    END IF;
END $$;

ALTER TABLE core.tenants
    ADD COLUMN prices_include_tax      boolean NOT NULL DEFAULT false,
    ADD COLUMN tax_registration_label  text CHECK (length(tax_registration_label) <= 30),
    ADD COLUMN tax_registration_number text CHECK (length(tax_registration_number) <= 50);

CREATE TABLE core.tax_rules (
    id                 uuid         NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id          uuid         NOT NULL REFERENCES core.tenants (id),
    name               text         NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
    kind               text         NOT NULL CHECK (kind IN ('tax', 'charge')),
    rate               numeric(6,3) NOT NULL CHECK (rate >= 0 AND rate <= 100),
    -- Taxes only: also tax the charges (e.g. GST on the service charge).
    applies_to_charges boolean      NOT NULL DEFAULT false,
    sort_order         int          NOT NULL DEFAULT 0,
    is_active          boolean      NOT NULL DEFAULT true,
    created_at         timestamptz  NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, name),
    CHECK (kind = 'tax' OR NOT applies_to_charges)
);
CREATE INDEX tax_rules_tenant_idx ON core.tax_rules (tenant_id, sort_order);

CREATE TABLE core.bill_charges (
    id         uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id  uuid          NOT NULL,
    bill_id    uuid          NOT NULL,
    name       text          NOT NULL,
    kind       text          NOT NULL CHECK (kind IN ('tax', 'charge')),
    rate       numeric(6,3)  NOT NULL,
    amount     numeric(12,2) NOT NULL CHECK (amount >= 0),
    -- true = already inside the menu prices ("incl. GST"), not added on top.
    included   boolean       NOT NULL DEFAULT false,
    sort_order int           NOT NULL DEFAULT 0,
    FOREIGN KEY (tenant_id, bill_id) REFERENCES core.bills (tenant_id, id)
);
CREATE INDEX bill_charges_bill_idx ON core.bill_charges (bill_id);
CREATE TRIGGER bill_charges_append_only BEFORE UPDATE OR DELETE ON core.bill_charges
    FOR EACH ROW EXECUTE FUNCTION core.tg_append_only();

GRANT SELECT, INSERT, UPDATE, DELETE ON core.tax_rules TO dinecore_exec;   -- configuration, not history
GRANT SELECT, INSERT                 ON core.bill_charges TO dinecore_exec;

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['tax_rules', 'bill_charges'] LOOP
        EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON core.%I TO dinecore_exec
                        USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id())', t);
    END LOOP;
END $$;

-- Carry over each restaurant's current settings (from its first branch).
WITH first_branch AS (
    SELECT DISTINCT ON (tenant_id) tenant_id, tax_rate, service_charge_rate, tax_inclusive
      FROM core.branches WHERE archived_at IS NULL
     ORDER BY tenant_id, created_at
)
INSERT INTO core.tax_rules (tenant_id, name, kind, rate, applies_to_charges, sort_order)
SELECT tenant_id, 'Service charge', 'charge', service_charge_rate, false, 0 FROM first_branch WHERE service_charge_rate > 0
UNION ALL
SELECT tenant_id, 'Tax', 'tax', tax_rate, true, 1 FROM first_branch WHERE tax_rate > 0;

UPDATE core.tenants t SET prices_include_tax = fb.tax_inclusive
  FROM (SELECT DISTINCT ON (tenant_id) tenant_id, tax_inclusive FROM core.branches
         WHERE archived_at IS NULL ORDER BY tenant_id, created_at) fb
 WHERE fb.tenant_id = t.id AND fb.tax_inclusive;

INSERT INTO meta.schema_migrations (version, name) VALUES ('008', 'taxes_charges');
COMMIT;
