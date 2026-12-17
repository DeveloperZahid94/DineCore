-- =============================================================================
-- V029: four plans that differ, and indexes for lists that grow.
--   Plans     only trial, starter, growth and business remain. Restaurants on any
--             other plan move to the smallest of the four that gives them at least
--             the same limits. Invoices keep the plan name they were issued with.
--   Modules   every plan had every module, so the plan cards were not true. Plans
--             the admin has not changed yet get the modules their card promises.
--   Indexes   bills and table sessions by date, admin history, totals over all
--             restaurants. Without them these screens read every row ever written.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

UPDATE core.tenants t
   SET plan_id = (SELECT n.id FROM core.subscription_plans n
                   WHERE n.code IN ('starter', 'growth', 'business')
                   ORDER BY (n.max_branches >= o.max_branches AND n.max_tables >= o.max_tables AND n.max_staff >= o.max_staff) DESC,
                            CASE WHEN n.max_branches >= o.max_branches AND n.max_tables >= o.max_tables AND n.max_staff >= o.max_staff
                                 THEN n.sort_order ELSE -n.sort_order END
                   LIMIT 1)
  FROM core.subscription_plans o
 WHERE o.id = t.plan_id AND o.code NOT IN ('trial', 'starter', 'growth', 'business');
DELETE FROM core.subscription_plans WHERE code NOT IN ('trial', 'starter', 'growth', 'business');
ALTER TABLE core.subscription_plans ADD CONSTRAINT subscription_plans_known_chk CHECK (code IN ('trial', 'starter', 'growth', 'business'));

UPDATE core.subscription_plans p
   SET modules = v.modules, description = v.description, features = v.features::jsonb, updated_at = now()
  FROM (VALUES
    ('trial', ARRAY['reports', 'expenses', 'payroll', 'audit', 'whatsapp', 'games', 'ai'],
        'Try everything free for 30 days.', '["Every feature included","No card needed"]'),
    ('starter', ARRAY['games'],
        'One restaurant: QR ordering, kitchen and cashier.', '["QR ordering","Kitchen display","Cashier & bills","Guest games"]'),
    ('growth', ARRAY['reports', 'expenses', 'whatsapp', 'games', 'ai'],
        'Up to 5 branches, with reports, expenses, WhatsApp and AI.',
        '["Everything in Starter","Dashboard & reports","Expenses","WhatsApp updates","AI concierge & menu tools"]'),
    ('business', ARRAY['reports', 'expenses', 'payroll', 'audit', 'whatsapp', 'games', 'ai'],
        'Chains and groups: up to 50 branches, with payroll and audit log.',
        '["Everything in Growth","Payroll & leave","Audit log","Own email domain"]')
  ) AS v (code, modules, description, features)
 WHERE p.code = v.code
   AND p.modules @> ARRAY['reports', 'expenses', 'payroll', 'audit', 'whatsapp', 'games', 'ai'];

CREATE INDEX bills_branch_created_idx     ON core.bills (tenant_id, branch_id, created_at DESC);
CREATE INDEX sessions_branch_opened_idx   ON core.table_sessions (tenant_id, branch_id, opened_at);
CREATE INDEX requests_branch_created_idx  ON core.service_requests (tenant_id, branch_id, created_at);
CREATE INDEX audit_platform_time_idx      ON core.audit_logs (created_at DESC) WHERE actor_type = 'platform_admin';
CREATE INDEX orders_placed_brin           ON core.orders USING brin (placed_at);
CREATE INDEX bills_paid_brin              ON core.bills  USING brin (paid_at);

INSERT INTO meta.schema_migrations (version, name) VALUES ('029', 'plans_and_speed');
COMMIT;
