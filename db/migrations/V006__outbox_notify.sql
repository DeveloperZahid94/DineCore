-- =============================================================================
-- V006 — Wake the outbox dispatcher immediately (LISTEN dinecore_outbox)
-- instead of waiting for its next poll. Payload-free: listeners just drain.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '006') THEN
        RAISE EXCEPTION 'Migration V006 is already applied';
    END IF;
END $$;

CREATE FUNCTION core.tg_outbox_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('dinecore_outbox', '');
    RETURN NULL;
END $$;

CREATE TRIGGER outbox_notify AFTER INSERT ON core.outbox_events
    FOR EACH STATEMENT EXECUTE FUNCTION core.tg_outbox_notify();

INSERT INTO meta.schema_migrations (version, name) VALUES ('006', 'outbox_notify');
COMMIT;
