-- =============================================================================
-- V007 — Memberships & platform billing, temporary passwords, per-tenant
-- email providers.
--
--   * subscription_plans gain pricing / description / features so the platform
--     admin can define memberships from the console.
--   * tenants gain a subscription (cycle, billing email, status, cancellation).
--   * platform_invoices: what each restaurant owes DineCore, with due dates,
--     payment records and reminder tracking.
--   * users gain must_change_password / password_expires_at for temporary
--     passwords issued by the platform admin.
--   * tenant_email_settings: Brevo / SendGrid / SMTP per restaurant. The
--     API key or SMTP password is encrypted by the API (AES-256-GCM) before it
--     reaches the database; the database never sees it in clear text.
--
-- Platform tables get NO grants: only plat.* / sys.* functions (owned by
-- dinecore_owner) can touch them.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '007') THEN
        RAISE EXCEPTION 'Migration V007 is already applied';
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1. Temporary passwords
-- -----------------------------------------------------------------------------
ALTER TABLE core.users
    ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
    ADD COLUMN password_expires_at  timestamptz;

ALTER TYPE core.user_claims_type ADD ATTRIBUTE must_change_password boolean;

-- -----------------------------------------------------------------------------
-- 2. Membership plans (defined by the platform admin)
-- -----------------------------------------------------------------------------
ALTER TABLE core.subscription_plans
    ADD COLUMN description  text          NOT NULL DEFAULT '' CHECK (length(description) <= 300),
    ADD COLUMN price_yearly numeric(12,2) NOT NULL DEFAULT 0 CHECK (price_yearly >= 0),
    ADD COLUMN currency     char(3)       NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
    ADD COLUMN trial_days   int           NOT NULL DEFAULT 0 CHECK (trial_days BETWEEN 0 AND 365),
    ADD COLUMN features     jsonb         NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(features) = 'array'),
    ADD COLUMN sort_order   int           NOT NULL DEFAULT 0,
    ADD COLUMN updated_at   timestamptz   NOT NULL DEFAULT now(),
    ADD CONSTRAINT subscription_plans_code_chk CHECK (code ~ '^[a-z0-9][a-z0-9_-]{1,29}$'),
    ADD CONSTRAINT subscription_plans_name_chk CHECK (length(name) BETWEEN 2 AND 60);

-- Sensible starting prices for the built-in plans (editable from the console).
UPDATE core.subscription_plans SET trial_days = 30, sort_order = 0,
       description = 'Try everything free for 30 days.' WHERE code = 'trial';
UPDATE core.subscription_plans SET price_monthly = 29, price_yearly = 290, sort_order = 1,
       description = 'One restaurant, QR ordering, kitchen and cashier.' WHERE code = 'starter' AND price_monthly = 0;
UPDATE core.subscription_plans SET price_monthly = 79, price_yearly = 790, sort_order = 2,
       description = 'Up to 5 branches with reports and AI menu tools.' WHERE code = 'growth' AND price_monthly = 0;
UPDATE core.subscription_plans SET price_monthly = 199, price_yearly = 1990, sort_order = 3,
       description = 'Chains and groups: 50 branches, priority support.' WHERE code = 'business' AND price_monthly = 0;
UPDATE core.subscription_plans SET features = CASE code
        WHEN 'trial'    THEN '["QR ordering","Kitchen display","Cashier & bills"]'
        WHEN 'starter'  THEN '["QR ordering","Kitchen display","Cashier & bills","Email support"]'
        WHEN 'growth'   THEN '["Everything in Starter","Up to 5 branches","Reports & exports","AI menu tools"]'
        WHEN 'business' THEN '["Everything in Growth","Up to 50 branches","Priority support","Custom email domain"]'
    END::jsonb
 WHERE code IN ('trial', 'starter', 'growth', 'business');

-- -----------------------------------------------------------------------------
-- 3. Tenant subscription. plan_expires_at (V002) = end of the paid period.
-- -----------------------------------------------------------------------------
ALTER TABLE core.tenants
    ADD COLUMN billing_cycle        text    NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly', 'yearly')),
    ADD COLUMN billing_email        text    CHECK (billing_email IS NULL OR (billing_email = lower(billing_email)
                                                   AND billing_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
    ADD COLUMN subscription_status  text    NOT NULL DEFAULT 'trialing'
                                            CHECK (subscription_status IN ('trialing', 'active', 'past_due', 'cancelled')),
    ADD COLUMN cancel_at_period_end boolean NOT NULL DEFAULT false,
    ADD COLUMN cancelled_at         timestamptz,
    ADD COLUMN cancel_reason        text    CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 300);

UPDATE core.tenants t
   SET subscription_status = CASE WHEN p.code = 'trial' THEN 'trialing' ELSE 'active' END
  FROM core.subscription_plans p
 WHERE p.id = t.plan_id;

-- -----------------------------------------------------------------------------
-- 4. Platform invoices (DineCore -> restaurant)
-- -----------------------------------------------------------------------------
CREATE SEQUENCE core.platform_invoice_seq;

CREATE TABLE core.platform_invoices (
    id                uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id         uuid          NOT NULL REFERENCES core.tenants (id),
    number            text          NOT NULL UNIQUE,
    plan_code         text          NOT NULL,
    billing_cycle     text          NOT NULL CHECK (billing_cycle IN ('monthly', 'yearly')),
    description       text          NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
    period_start      date          NOT NULL,
    period_end        date          NOT NULL,
    amount            numeric(12,2) NOT NULL CHECK (amount >= 0),
    currency          char(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    issued_at         timestamptz   NOT NULL DEFAULT now(),
    due_date          date          NOT NULL,
    status            text          NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'void')),
    paid_at           timestamptz,
    payment_method    text          CHECK (payment_method IN ('bank_transfer', 'card', 'cash', 'cheque', 'online', 'other')),
    payment_reference text          CHECK (length(payment_reference) <= 120),
    void_reason       text          CHECK (length(void_reason) <= 300),
    notes             text          CHECK (length(notes) <= 500),
    reminder_count    int           NOT NULL DEFAULT 0,
    last_reminder_at  timestamptz,
    created_by        uuid          REFERENCES core.platform_admins (id),
    created_at        timestamptz   NOT NULL DEFAULT now(),
    updated_at        timestamptz   NOT NULL DEFAULT now(),
    CHECK (period_end > period_start),
    CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
    CHECK (status <> 'paid' OR payment_method IS NOT NULL),
    CHECK (status <> 'void' OR void_reason IS NOT NULL)
);
-- One live invoice per tenant and period: generating twice is a no-op.
CREATE UNIQUE INDEX platform_invoices_period_uq ON core.platform_invoices (tenant_id, period_start) WHERE status <> 'void';
CREATE INDEX platform_invoices_open_idx   ON core.platform_invoices (due_date) WHERE status = 'open';
CREATE INDEX platform_invoices_tenant_idx ON core.platform_invoices (tenant_id, issued_at DESC);
-- -----------------------------------------------------------------------------
-- 5. Per-tenant email provider
-- -----------------------------------------------------------------------------
CREATE TABLE core.tenant_email_settings (
    tenant_id    uuid        NOT NULL PRIMARY KEY REFERENCES core.tenants (id),
    provider     text        NOT NULL CHECK (provider IN ('brevo', 'sendgrid', 'smtp')),
    from_email   text        NOT NULL CHECK (from_email = lower(from_email) AND from_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    from_name    text        NOT NULL CHECK (length(from_name) BETWEEN 1 AND 120),
    reply_to     text        CHECK (reply_to IS NULL OR reply_to ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    secret_enc   text        NOT NULL,                 -- base64(iv|tag|ciphertext), encrypted by the API
    secret_hint  text        NOT NULL CHECK (length(secret_hint) <= 8),
    smtp_host    text        CHECK (smtp_host IS NULL OR smtp_host ~ '^[A-Za-z0-9.-]{1,253}$'),
    smtp_port    int         CHECK (smtp_port BETWEEN 1 AND 65535),
    smtp_secure  boolean     NOT NULL DEFAULT false,
    smtp_user    text        CHECK (length(smtp_user) <= 254),
    is_enabled   boolean     NOT NULL DEFAULT true,
    last_test_at timestamptz,
    last_test_ok boolean,
    last_error   text,
    updated_by   uuid        REFERENCES core.platform_admins (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CHECK (provider <> 'smtp' OR (smtp_host IS NOT NULL AND smtp_port IS NOT NULL))
);

ALTER TABLE core.platform_invoices     ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_email_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON core.platform_invoices, core.tenant_email_settings FROM PUBLIC, dinecore_exec, dinecore_app;
REVOKE ALL ON SEQUENCE core.platform_invoice_seq FROM PUBLIC, dinecore_exec, dinecore_app;

INSERT INTO meta.schema_migrations (version, name) VALUES ('007', 'memberships_email');
COMMIT;
