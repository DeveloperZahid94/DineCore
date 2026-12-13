-- =============================================================================
-- V012 — WhatsApp notifications (with consent).
--
--   * tenant_whatsapp_settings: the restaurant's own WhatsApp sender (Meta Cloud
--     API or Twilio; a "dev" log-only provider for local testing). The access
--     token is encrypted by the API (AES-256-GCM) and never returned.
--   * whatsapp_contacts: one row per restaurant + phone with the CURRENT consent;
--     consent_events keeps the full, append-only evidence (who, when, how).
--   * session_guests.whatsapp_phone: the phone a guest asked updates for, so the
--     right people get order updates and receipts (it follows merged tables).
--   * whatsapp_messages: the send queue + delivery log. Rows are created inside
--     the business transaction (a trigger on the outbox), so a message is only
--     queued for something that really happened, and only with consent.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '012') THEN
        RAISE EXCEPTION 'Migration V012 is already applied';
    END IF;
END $$;

CREATE TABLE core.tenant_whatsapp_settings (
    tenant_id            uuid        NOT NULL PRIMARY KEY REFERENCES core.tenants (id),
    provider             text        NOT NULL CHECK (provider IN ('meta', 'twilio', 'dev')),
    is_enabled           boolean     NOT NULL DEFAULT false,
    sender_id            text        CHECK (sender_id ~ '^[0-9A-Za-z+:_-]{3,64}$'),   -- Meta phone-number ID / Twilio sender number
    account_id           text        CHECK (account_id ~ '^[0-9A-Za-z_-]{3,64}$'),    -- Twilio Account SID
    secret_enc           text,                                                       -- base64(iv|tag|ciphertext)
    secret_hint          text        CHECK (length(secret_hint) <= 8),
    default_country_code text        NOT NULL DEFAULT '92' CHECK (default_country_code ~ '^[1-9][0-9]{0,3}$'),
    template_language    text        NOT NULL DEFAULT 'en' CHECK (template_language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
    send_order_updates   boolean     NOT NULL DEFAULT true,
    send_receipts        boolean     NOT NULL DEFAULT true,
    send_reservations    boolean     NOT NULL DEFAULT true,
    templates            jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(templates) = 'object'),
    last_test_at         timestamptz,
    last_test_ok         boolean,
    last_error           text,
    updated_by           uuid,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    version              int         NOT NULL DEFAULT 1,
    CHECK (provider = 'dev' OR NOT is_enabled OR (sender_id IS NOT NULL AND secret_enc IS NOT NULL)),
    CHECK (provider <> 'twilio' OR NOT is_enabled OR account_id IS NOT NULL)
);
CREATE TRIGGER whatsapp_settings_touch BEFORE UPDATE ON core.tenant_whatsapp_settings FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.whatsapp_contacts (
    tenant_id    uuid        NOT NULL REFERENCES core.tenants (id),
    phone        text        NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
    opted_in     boolean     NOT NULL,
    changed_at   timestamptz NOT NULL DEFAULT now(),
    -- Random token in every message's "stop" link. It can only unsubscribe.
    stop_token   text        NOT NULL UNIQUE CHECK (stop_token ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (tenant_id, phone)
);

CREATE TABLE core.consent_events (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id      uuid        NOT NULL REFERENCES core.tenants (id),
    phone          text        NOT NULL,
    channel        text        NOT NULL DEFAULT 'whatsapp' CHECK (channel = 'whatsapp'),
    action         text        NOT NULL CHECK (action IN ('opt_in', 'opt_out')),
    source         text        NOT NULL CHECK (source IN ('guest_app', 'staff', 'stop_link', 'guest_app_stop')),
    wording        text        CHECK (length(wording) <= 400),   -- exactly what the person agreed to
    session_id     uuid,
    reservation_id uuid,
    actor_user     uuid,
    at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_events_phone_idx ON core.consent_events (tenant_id, phone, at DESC);
CREATE TRIGGER consent_events_append_only BEFORE UPDATE OR DELETE ON core.consent_events
    FOR EACH ROW EXECUTE FUNCTION core.tg_append_only();

ALTER TABLE core.session_guests ADD COLUMN whatsapp_phone text CHECK (whatsapp_phone ~ '^\+[1-9][0-9]{7,14}$');
ALTER TABLE core.reservations   ADD COLUMN whatsapp_phone text CHECK (whatsapp_phone ~ '^\+[1-9][0-9]{7,14}$');

CREATE TABLE core.whatsapp_messages (
    id                  uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id           uuid        NOT NULL REFERENCES core.tenants (id),
    branch_id           uuid,
    phone               text,                                  -- cleared by the retention purge
    phone_hint          text        NOT NULL,                  -- "…4567" for the log
    kind                text        NOT NULL CHECK (kind IN ('order_confirmed', 'order_ready', 'order_cancelled', 'receipt',
                                                             'reservation_confirmed', 'reservation_cancelled', 'test')),
    params              jsonb       NOT NULL DEFAULT '{}'::jsonb,
    status              text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped')),
    attempts            int         NOT NULL DEFAULT 0,
    next_attempt_at     timestamptz NOT NULL DEFAULT now(),
    dedupe_key          text        NOT NULL,
    provider            text,
    provider_message_id text,
    error               text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    sent_at             timestamptz,
    UNIQUE (tenant_id, dedupe_key)
);
CREATE INDEX whatsapp_due_idx ON core.whatsapp_messages (next_attempt_at) WHERE status IN ('queued', 'sending');
CREATE INDEX whatsapp_log_idx ON core.whatsapp_messages (tenant_id, created_at DESC);

-- Placeholder; the real body lives in db/functions/R__52_app_whatsapp.sql.
CREATE FUNCTION core.tg_whatsapp_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
CREATE TRIGGER outbox_whatsapp AFTER INSERT ON core.outbox_events FOR EACH ROW
    WHEN (NEW.topic IN ('order.created', 'order.ready', 'order.cancelled', 'payment.recorded', 'reservation.changed'))
    EXECUTE FUNCTION core.tg_whatsapp_enqueue();

-- -----------------------------------------------------------------------------
-- Privileges & RLS. The send queue is touched only by owner-run sys.* functions.
-- -----------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON core.tenant_whatsapp_settings, core.whatsapp_contacts TO dinecore_exec;
GRANT SELECT, INSERT         ON core.consent_events TO dinecore_exec;
GRANT SELECT                 ON core.whatsapp_messages TO dinecore_exec;
GRANT INSERT                 ON core.whatsapp_messages TO dinecore_exec;   -- "send test message"

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['tenant_whatsapp_settings', 'whatsapp_contacts', 'consent_events', 'whatsapp_messages'] LOOP
        EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON core.%I TO dinecore_exec
                        USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id())', t);
    END LOOP;
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('012', 'whatsapp');
COMMIT;
