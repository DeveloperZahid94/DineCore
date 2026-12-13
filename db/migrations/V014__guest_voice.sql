-- =============================================================================
-- V014 — Spoken messages on the guest's phone (per branch): a confirmation when
-- they order, and "on its way" when the food is ready. Spoken by the guest's
-- own browser; the guest can mute it.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '014') THEN
        RAISE EXCEPTION 'Migration V014 is already applied';
    END IF;
END $$;

ALTER TABLE core.branch_kitchen_settings
    ADD COLUMN guest_voice_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN guest_placed_text   text    NOT NULL
        DEFAULT 'Thank you! Your order {order} has been sent to the kitchen. It will be ready in about {minutes} minutes.'
        CHECK (length(guest_placed_text) BETWEEN 1 AND 200),
    ADD COLUMN guest_ready_text    text    NOT NULL
        DEFAULT 'Good news! Your order {order} is ready and on its way to your table. You will receive it shortly.'
        CHECK (length(guest_ready_text) BETWEEN 1 AND 200),
    ADD COLUMN guest_voice_lang    text    NOT NULL DEFAULT 'en-US' CHECK (guest_voice_lang ~ '^[a-z]{2,3}(-[A-Z]{2})?$');

INSERT INTO meta.schema_migrations (version, name) VALUES ('014', 'guest_voice');
COMMIT;
