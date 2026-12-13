-- =============================================================================
-- V015 — Guest ratings & reviews. One review per guest phone per visit (they
-- can change it until two hours after the table closes). Only guests who
-- actually ordered can review; staff see them in Reports.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '015') THEN
        RAISE EXCEPTION 'Migration V015 is already applied';
    END IF;
END $$;

CREATE TABLE core.reviews (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    session_id  uuid        NOT NULL,
    guest_id    uuid        NOT NULL UNIQUE,              -- one per guest phone per visit
    table_id    uuid        NOT NULL,
    rating      smallint    NOT NULL CHECK (rating BETWEEN 1 AND 5),
    food        smallint    CHECK (food BETWEEN 1 AND 5),
    service     smallint    CHECK (service BETWEEN 1 AND 5),
    tags        text[]      NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 8),
    comment     text        CHECK (length(comment) <= 500),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE INDEX reviews_branch_time_idx ON core.reviews (tenant_id, branch_id, created_at DESC);
CREATE TRIGGER reviews_touch BEFORE UPDATE ON core.reviews FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

GRANT SELECT, INSERT, UPDATE ON core.reviews TO dinecore_exec;
ALTER TABLE core.reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.reviews TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('015', 'reviews');
COMMIT;
