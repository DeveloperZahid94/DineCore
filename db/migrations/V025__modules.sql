-- =============================================================================
-- Modules: optional parts of DineCore that a membership plan includes or not.
--   app_modules              the catalog (seeded here; the platform admin ticks
--                            them per plan). "permissions" are refused when the
--                            module is off, so every screen and function that
--                            needs them stops working at once.
--   subscription_plans.modules   the module codes a plan includes
--   tenants.module_overrides     per restaurant: {"payroll": true} forces a
--                                module on, false forces it off; missing = plan
-- Core parts (orders, kitchen, floor, cashier, menu, tables, staff, settings)
-- are listed with is_core = true for the console, and are always on.
-- Existing plans get every module, so nothing changes until the admin unticks.
-- Platform tables: no grants (only definer functions read them).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE core.app_modules (
    code        text    NOT NULL PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,29}$'),
    name        text    NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
    description text    NOT NULL DEFAULT '' CHECK (length(description) <= 300),
    icon        text    NOT NULL DEFAULT 'box',
    app         text    NOT NULL CHECK (app IN ('staff', 'guest', 'both')),
    menu        text[]  NOT NULL DEFAULT '{}',     -- where it shows (for the console)
    permissions text[]  NOT NULL DEFAULT '{}',     -- refused while the module is off
    is_core     boolean NOT NULL DEFAULT false,
    sort_order  int     NOT NULL DEFAULT 0
);

INSERT INTO core.app_modules (code, name, description, icon, app, menu, permissions, is_core, sort_order) VALUES
    ('ordering',  'QR ordering & orders', 'Guests scan, order and track; staff see every order.', 'qr', 'both',
        '{"Guest menu","Orders"}', '{}', true, 1),
    ('kitchen',   'Kitchen display', 'Tickets by station, voice call-outs, ready alerts.', 'chef', 'staff',
        '{"Kitchen"}', '{}', true, 2),
    ('floor',     'Floor & waiters', 'Tables, serving, guest calls, shifts and waiter assignment.', 'serve', 'staff',
        '{"Floor"}', '{}', true, 3),
    ('cashier',   'Cashier & bills', 'Bills, split bills, payments and bill history.', 'wallet', 'staff',
        '{"Cashier","Bills"}', '{}', true, 4),
    ('setup',     'Menu, tables, staff & settings', 'Everything needed to run the restaurant.', 'settings', 'staff',
        '{"Menu","Tables & QR","Staff","Settings"}', '{}', true, 5),
    ('reports',   'Dashboard & reports', 'Live dashboard, sales reports, staff performance and exports.', 'chart', 'staff',
        '{"Dashboard","Reports","Staff → Performance"}', '{report.read}', false, 10),
    ('expenses',  'Expenses', 'Spending, suppliers, credit and the expense report.', 'coins', 'staff',
        '{"Expenses"}', '{expense.read,expense.manage}', false, 11),
    ('payroll',   'Payroll', 'Pay runs, payslips, bonuses, advances and leave.', 'cash', 'staff',
        '{"Payroll","My dashboard → Pay & leave"}', '{payroll.manage}', false, 12),
    ('audit',     'Audit log', 'Who did what, and when.', 'audit', 'staff',
        '{"Audit log"}', '{audit.read}', false, 13),
    ('whatsapp',  'WhatsApp updates', 'Order updates and receipts to guests on WhatsApp.', 'send', 'both',
        '{"Settings → WhatsApp","Guest opt-in"}', '{}', false, 20),
    ('games',     'Guest games', '"Play while you wait" games for guests.', 'game', 'guest',
        '{"Guest games","Tables → games switch"}', '{}', false, 21),
    ('ai',        'AI concierge', 'Guests ask the menu in their own words.', 'sparkles', 'guest',
        '{"Guest \"Ask AI\""}', '{}', false, 22);

ALTER TABLE core.subscription_plans
    ADD COLUMN modules text[] NOT NULL DEFAULT '{}';
UPDATE core.subscription_plans
   SET modules = ARRAY(SELECT code FROM core.app_modules WHERE NOT is_core ORDER BY sort_order);

ALTER TABLE core.tenants
    ADD COLUMN module_overrides jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(module_overrides) = 'object');

COMMIT;
