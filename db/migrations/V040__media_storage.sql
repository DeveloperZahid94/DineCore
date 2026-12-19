-- =============================================================================
-- V040: storage for photos and 3D models.
--   core.subscription_plans.max_media_mb   how much a restaurant on this plan may
--                                         keep in uploaded files (checked on upload)
--   core.media_settings                    one row: the automatic clean-up of files
--                                         nothing uses any more ('off', 'report' =
--                                         only log what it would delete, 'on'), and
--                                         when it last ran (one run a day, whichever
--                                         API server gets there first)
-- The files themselves are on the API's disk (MediaStore); what is still in use is
-- read from the database (plat._media_in_use, R__85). Each clean-up that deletes
-- something is written to the restaurant's audit log.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

ALTER TABLE core.subscription_plans
    ADD COLUMN max_media_mb int NOT NULL DEFAULT 500 CHECK (max_media_mb BETWEEN 10 AND 100000);

CREATE TABLE core.media_settings (
    only_row    boolean     NOT NULL DEFAULT true PRIMARY KEY CHECK (only_row),
    auto_mode   text        NOT NULL DEFAULT 'report' CHECK (auto_mode IN ('off', 'report', 'on')),
    last_run_at timestamptz,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO core.media_settings DEFAULT VALUES;
ALTER TABLE core.media_settings ENABLE ROW LEVEL SECURITY;

INSERT INTO meta.schema_migrations (version, name) VALUES ('040', 'media_storage') ON CONFLICT (version) DO NOTHING;
COMMIT;
