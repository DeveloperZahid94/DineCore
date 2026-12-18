-- =============================================================================
-- V031 — Indexes for the finance reports (db/functions/R__61).
--   * voided bills by when they were voided (the bill register lists them in
--     their period; rare rows, so a small partial index)
--   * expenses by category within a branch and period (the expense book filter)
-- Paid bills, payments and expense payments already have (tenant, branch, time)
-- indexes. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '031') THEN
        RAISE EXCEPTION 'Migration V031 is already applied';
    END IF;
END $$;

CREATE INDEX bills_branch_voided_idx ON core.bills (tenant_id, branch_id, voided_at) WHERE status = 'void';
CREATE INDEX expenses_branch_category_idx ON core.expenses (tenant_id, branch_id, category_id, expense_date) WHERE voided_at IS NULL;

INSERT INTO meta.schema_migrations (version, name) VALUES ('031', 'finance_report_indexes');

COMMIT;
