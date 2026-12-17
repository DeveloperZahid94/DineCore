-- =============================================================================
-- V030: messages to restaurants, pausing one of them, and maintenance mode.
--   core.platform_notices   one row per message. tenant_id NULL = every restaurant.
--     starts_at   shown from here
--     stops_at    from here the service is stopped: before it, the message is a
--                 warning with a countdown. NULL = message only.
--     ends_at     switches itself off. cancelled_at = switched off by an admin or,
--                 with until_paid, by the payment of the last open invoice.
--     guest_message  guests see only this, never "message"
-- Platform table: no grants (only definer functions read it).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE core.platform_notices (
    id            uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id     uuid        REFERENCES core.tenants (id),
    tone          text        NOT NULL CHECK (tone IN ('info', 'warning', 'danger')),
    message       text        NOT NULL CHECK (length(message) BETWEEN 3 AND 300),
    guest_message text        CHECK (length(guest_message) BETWEEN 3 AND 300),
    starts_at     timestamptz NOT NULL DEFAULT now(),
    stops_at      timestamptz CHECK (stops_at >= starts_at),
    ends_at       timestamptz CHECK (ends_at > starts_at AND (stops_at IS NULL OR ends_at > stops_at)),
    until_paid    boolean     NOT NULL DEFAULT false CHECK (NOT until_paid OR tenant_id IS NOT NULL),
    created_by    uuid        NOT NULL REFERENCES core.platform_admins (id),
    created_at    timestamptz NOT NULL DEFAULT now(),
    cancelled_at  timestamptz
);
CREATE INDEX platform_notices_live_idx ON core.platform_notices (starts_at) WHERE cancelled_at IS NULL;
ALTER TABLE core.platform_notices ENABLE ROW LEVEL SECURITY;

INSERT INTO meta.schema_migrations (version, name) VALUES ('030', 'platform_notices');
COMMIT;
