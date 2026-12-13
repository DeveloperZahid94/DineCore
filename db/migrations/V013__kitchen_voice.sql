-- =============================================================================
-- V013 — Kitchen voice announcements (per branch).
--   The kitchen screen reads new orders aloud with the browser's own speech
--   engine (nothing leaves the device). Each branch chooses the message, the
--   language/accent and the speed.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '013') THEN
        RAISE EXCEPTION 'Migration V013 is already applied';
    END IF;
END $$;

CREATE TABLE core.branch_kitchen_settings (
    branch_id      uuid          NOT NULL PRIMARY KEY,
    tenant_id      uuid          NOT NULL,
    voice_enabled  boolean       NOT NULL DEFAULT true,
    voice_template text          NOT NULL DEFAULT 'New order {order} for table {table}. {items}.'
                                 CHECK (length(voice_template) BETWEEN 1 AND 200),
    voice_lang     text          NOT NULL DEFAULT 'en-US' CHECK (voice_lang ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
    voice_rate     numeric(3,2)  NOT NULL DEFAULT 1.00 CHECK (voice_rate BETWEEN 0.50 AND 1.50),
    updated_by     uuid,
    updated_at     timestamptz   NOT NULL DEFAULT now(),
    version        int           NOT NULL DEFAULT 1,
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE TRIGGER branch_kitchen_settings_touch BEFORE UPDATE ON core.branch_kitchen_settings
    FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

GRANT SELECT, INSERT, UPDATE ON core.branch_kitchen_settings TO dinecore_exec;
ALTER TABLE core.branch_kitchen_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.branch_kitchen_settings TO dinecore_exec
    USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id());

INSERT INTO meta.schema_migrations (version, name) VALUES ('013', 'kitchen_voice');
COMMIT;
