-- =============================================================================
-- V033 — Session control: one device at a time per person, and signing out
-- screens that nobody is using.
--
--   user_claims_type.session_id   the sign-in (refresh-token family) an access
--                                 token belongs to, so the API can refuse a
--                                 token whose sign-in has been ended
--   user_claims_type.idle_minutes the restaurant's idle limit (NULL = off)
--   refresh_tokens (family_id, created_at) index: "why did this sign-in end?"
--
-- The rules live in tenants.settings (no new columns):
--   settings.idleMinutes  int     sign out after this many minutes without use (absent = off)
--   settings.oneDevice    boolean one device at a time per person (absent = on)
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

ALTER TYPE core.user_claims_type ADD ATTRIBUTE session_id uuid;
ALTER TYPE core.user_claims_type ADD ATTRIBUTE idle_minutes int;

CREATE INDEX refresh_tokens_family_time_idx ON core.refresh_tokens (family_id, created_at DESC);

INSERT INTO meta.schema_migrations (version, name) VALUES ('033', 'session_control');

COMMIT;
