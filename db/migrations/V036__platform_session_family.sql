-- =============================================================================
-- V036 — A platform admin's sign-in ends everywhere the moment they sign out.
--
-- Until now a platform access token (10 minutes) kept working after "Sign out":
-- only the refresh cookie was revoked. Like staff sign-ins (V033), a platform
-- sign-in is now one family of refresh tokens: every refresh keeps the family,
-- the access token carries its id, and the API checks on every request that the
-- family is still open (sys.platform_session_state, R__70). Signing out closes
-- the whole family.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

ALTER TABLE core.platform_sessions ADD COLUMN family_id uuid;
UPDATE core.platform_sessions SET family_id = id;
ALTER TABLE core.platform_sessions
    ALTER COLUMN family_id SET NOT NULL,
    ALTER COLUMN family_id SET DEFAULT uuidv7();
CREATE INDEX platform_sessions_family_idx ON core.platform_sessions (family_id) WHERE revoked_at IS NULL;

INSERT INTO meta.schema_migrations (version, name) VALUES ('036', 'platform_session_family');
COMMIT;
