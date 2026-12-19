-- =============================================================================
-- V041: membership plans are priced in Indian rupees.
--   The four built-in plans were seeded in USD (29 / 79 / 199 a month). They move
--   to INR, but only while they are exactly as seeded: a plan the platform admin
--   has already edited (other price or currency) is left alone. Invoices already
--   issued keep their own amount and currency; new invoices use the plan's.
--   New plans default to INR. The currency stays editable per plan (Plans tab).
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

ALTER TABLE core.subscription_plans ALTER COLUMN currency SET DEFAULT 'INR';

UPDATE core.subscription_plans p
   SET currency = 'INR', price_monthly = v.inr_m, price_yearly = v.inr_y
  FROM (VALUES ('trial',       0,      0,     0,     0),
               ('starter',    29,    290,  1499, 14990),
               ('growth',     79,    790,  3999, 39990),
               ('business',  199,   1990,  9999, 99990)) AS v(code, usd_m, usd_y, inr_m, inr_y)
 WHERE p.code = v.code
   AND p.currency = 'USD'
   AND p.price_monthly = v.usd_m
   AND p.price_yearly = v.usd_y;

INSERT INTO meta.schema_migrations (version, name) VALUES ('041', 'plans_inr') ON CONFLICT (version) DO NOTHING;

COMMIT;
