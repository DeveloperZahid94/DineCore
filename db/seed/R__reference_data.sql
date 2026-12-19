-- =============================================================================
-- Reference data: permissions, system roles, role->permission map, plans.
-- Repeatable & idempotent: safe to run any number of times.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO core.permissions (code, module, description) VALUES
    ('tenant.manage',     'tenant',   'Edit restaurant profile, branding and settings'),
    ('branch.all',        'branch',   'Access every branch without explicit assignment'),
    ('branch.read',       'branch',   'View branches'),
    ('branch.manage',     'branch',   'Create, edit and archive branches'),
    ('staff.read',        'staff',    'View staff'),
    ('staff.manage',      'staff',    'Invite, edit, disable staff and assign roles/branches'),
    ('table.read',        'table',    'View dining areas, tables and sessions'),
    ('table.manage',      'table',    'Manage dining areas, tables and QR codes'),
    ('table.move',        'table',    'Transfer and merge tables, move orders between tables'),
    ('reservation.manage','table',    'Book, seat and cancel reservations'),
    ('service.assign',    'service',  'Assign waiters to tables and manage shifts'),
    ('menu.read',         'menu',     'View the menu'),
    ('menu.manage',       'menu',     'Manage categories, items, variants and add-ons'),
    ('order.read',        'order',    'View orders'),
    ('order.manage',      'order',    'Confirm and update orders'),
    ('order.cancel',      'order',    'Cancel orders (reason required)'),
    ('kitchen.operate',   'kitchen',  'Work kitchen tickets'),
    ('kitchen.manage',    'kitchen',  'Configure kitchen stations and devices'),
    ('service.operate',   'service',  'Serve orders and handle customer requests'),
    ('bill.manage',       'billing',  'Generate and void bills'),
    ('payment.record',    'billing',  'Record cash payments'),
    ('payment.reverse',   'billing',  'Reverse payments (reason required)'),
    ('report.read',       'report',   'View reports and dashboards'),
    ('expense.read',      'expense',  'View expenses, suppliers and the expense report'),
    ('expense.manage',    'expense',  'Add, pay and void expenses; manage suppliers and advances'),
    ('payroll.manage',    'payroll',  'Pay settings, salary advances, approve and pay the monthly payroll'),
    ('audit.read',        'audit',    'View the audit log'),
    ('ai.use',            'ai',       'Use AI assistants (descriptions, insights)')
ON CONFLICT (code) DO UPDATE SET module = EXCLUDED.module, description = EXCLUDED.description;

INSERT INTO core.roles (code, name, description, rank) VALUES
    ('owner',           'Restaurant Owner', 'Full control of the restaurant',            10),
    ('admin',           'Restaurant Admin', 'Restaurant configuration and staff',        20),
    ('branch_manager',  'Branch Manager',   'Runs assigned branches',                    30),
    ('kitchen_manager', 'Kitchen Manager',  'Kitchen operations and stations',           40),
    ('cashier',         'Cashier',          'Billing and cash payments',                 50),
    ('waiter',          'Waiter',           'Table service and customer requests',       50),
    ('chef',            'Chef',             'Prepares orders',                           60),
    ('auditor',         'Auditor',          'Read-only access to reports and audit log', 60)
ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, rank = EXCLUDED.rank;

-- Rebuild the map from this file (the file is the source of truth).
DELETE FROM core.role_permissions;
INSERT INTO core.role_permissions (role_code, permission_code)
SELECT 'owner', code FROM core.permissions
UNION ALL
SELECT 'admin', code FROM core.permissions            -- same as owner; difference is rank (cannot manage owners)
UNION ALL
SELECT r, p FROM (VALUES
    ('branch_manager', 'branch.read'), ('branch_manager', 'staff.read'), ('branch_manager', 'staff.manage'),
    ('branch_manager', 'table.read'),  ('branch_manager', 'table.manage'),
    ('branch_manager', 'table.move'),  ('branch_manager', 'reservation.manage'),
    ('branch_manager', 'menu.read'),   ('branch_manager', 'menu.manage'),
    ('branch_manager', 'order.read'),  ('branch_manager', 'order.manage'), ('branch_manager', 'order.cancel'),
    ('branch_manager', 'kitchen.operate'), ('branch_manager', 'kitchen.manage'),
    ('branch_manager', 'service.operate'), ('branch_manager', 'bill.manage'),
    ('branch_manager', 'payment.record'),  ('branch_manager', 'payment.reverse'),
    ('branch_manager', 'report.read'), ('branch_manager', 'ai.use'),
    ('branch_manager', 'expense.read'), ('branch_manager', 'expense.manage'),
    ('branch_manager', 'service.assign'), ('branch_manager', 'payroll.manage'),

    ('kitchen_manager', 'branch.read'), ('kitchen_manager', 'menu.read'), ('kitchen_manager', 'order.read'),
    ('kitchen_manager', 'order.cancel'), ('kitchen_manager', 'kitchen.operate'), ('kitchen_manager', 'kitchen.manage'),

    ('chef', 'branch.read'), ('chef', 'menu.read'), ('chef', 'order.read'), ('chef', 'kitchen.operate'),

    ('cashier', 'branch.read'), ('cashier', 'table.read'), ('cashier', 'menu.read'), ('cashier', 'order.read'),
    ('cashier', 'bill.manage'), ('cashier', 'payment.record'),
    ('cashier', 'expense.read'), ('cashier', 'expense.manage'),

    ('waiter', 'branch.read'), ('waiter', 'table.read'), ('waiter', 'menu.read'), ('waiter', 'order.read'),
    ('waiter', 'order.manage'), ('waiter', 'service.operate'), ('waiter', 'table.move'), ('waiter', 'reservation.manage'),

    ('auditor', 'branch.all'), ('auditor', 'branch.read'), ('auditor', 'staff.read'), ('auditor', 'table.read'),
    ('auditor', 'menu.read'), ('auditor', 'order.read'), ('auditor', 'report.read'), ('auditor', 'audit.read'),
    ('auditor', 'expense.read')
) AS m(r, p);

-- Built-in membership plans. Inserted once; after that the platform admin owns
-- them (Plans tab in the console), so a re-run never overwrites their edits.
-- Prices are in Indian rupees (V041 moved the old USD seed); each plan's currency
-- can be changed in the Plans tab.
-- Four plans, no others (V029). What a plan includes is its modules: the
-- features are only the text on its card.
INSERT INTO core.subscription_plans
    (code, name, max_branches, max_tables, max_staff, price_monthly, price_yearly, currency, trial_days, sort_order, description, features, modules) VALUES
    ('trial',    'Free Trial', 1,   15,   10,   0,    0, 'INR', 30, 0, 'Try everything free for 30 days.',
        '["Every feature included","No card needed"]',
        '{reports,expenses,payroll,audit,whatsapp,games,ai}'),
    ('starter',  'Starter',    1,   30,   25,  1499, 14990, 'INR',  0, 1, 'One restaurant: QR ordering, kitchen and cashier.',
        '["QR ordering","Kitchen display","Cashier & bills","Guest games"]',
        '{games}'),
    ('growth',   'Growth',     5,  150,  150,  3999, 39990, 'INR',  0, 2, 'Up to 5 branches, with reports, expenses, WhatsApp and AI.',
        '["Everything in Starter","Dashboard & reports","Expenses","WhatsApp updates","AI concierge & menu tools"]',
        '{reports,expenses,whatsapp,games,ai}'),
    ('business', 'Business',  50, 2000, 2000, 9999, 99990, 'INR',  0, 3, 'Chains and groups: up to 50 branches, with payroll and audit log.',
        '["Everything in Growth","Payroll & leave","Audit log","Own email domain"]',
        '{reports,expenses,payroll,audit,whatsapp,games,ai}')
ON CONFLICT (code) DO NOTHING;

COMMIT;
