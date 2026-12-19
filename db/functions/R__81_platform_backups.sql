-- =============================================================================
-- Per-restaurant backups (V027). Repeatable. Run as dinecore_owner.
--   plat.tenant_backup_doc     a fresh backup, for download
--   plat.backups_overview      settings, sizes and what is stored
--   plat.backup_create / backup_doc / backup_settings_save
--   sys.backups_run_due        automatic backups: one restaurant per call (older API servers)
--   sys.backups_next_due / sys.backups_run_for   the same in two steps, so the API can skip a
--                              restaurant that failed and still back up the ones after it
-- A backup is JSON: every row of the restaurant, from one consistent snapshot.
-- Left out: sessions, pending notifications, platform messages and the backups themselves.
-- Restore: Platform console → Backups → Restore from a file (plat.tenant_restore, R__84),
-- or node tools/platform/tenant-backup.mjs restore <file>.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- The tables a backup holds, and how to find one restaurant's rows in each ($1 = its id).
-- Shared by the backup, the delete (R__84) and the restore, so they always agree.
CREATE OR REPLACE FUNCTION plat._backup_tables() RETURNS TABLE (name text, filter text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT c.relname::text,
           CASE WHEN c.relname = 'tenants' THEN 'id = $1'
                WHEN c.relname IN ('order_counters', 'bill_counters') THEN 'branch_id IN (SELECT id FROM core.branches WHERE tenant_id = $1)'
                ELSE 'tenant_id = $1' END
      FROM pg_class c
     WHERE c.relnamespace = 'core'::regnamespace AND c.relkind = 'r'
       AND c.relname NOT IN ('refresh_tokens', 'outbox_events', 'tenant_backups', 'platform_notices')
       AND (c.relname IN ('tenants', 'order_counters', 'bill_counters')
            OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped))
     ORDER BY c.relname
$$;
REVOKE EXECUTE ON FUNCTION plat._backup_tables() FROM dinecore_app;

-- STABLE on purpose: all tables are read from the calling statement's snapshot.
CREATE OR REPLACE FUNCTION plat._backup_doc(p_tenant_id uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t record; v json; parts text[] := '{}'; v_tenant record;
BEGIN
    SELECT x.name, p.code AS plan INTO v_tenant FROM core.tenants x JOIN core.subscription_plans p ON p.id = x.plan_id WHERE x.id = p_tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404'; END IF;
    FOR t IN SELECT * FROM plat._backup_tables()
    LOOP
        EXECUTE format('SELECT json_agg(row_to_json(x.*)) FROM core.%I x WHERE %s', t.name, t.filter) INTO v USING p_tenant_id;
        IF v IS NOT NULL THEN parts := parts || (to_json(t.name)::text || ':' || v::text); END IF;
    END LOOP;
    RETURN '{"format":"dinecore-tenant-backup","version":1,"tenantId":' || to_json(p_tenant_id)::text || ',"name":' || to_json(v_tenant.name)::text
        || ',"planCode":' || to_json(v_tenant.plan)::text || ',"takenAt":' || to_json(now())::text
        || ',"migration":' || to_json((SELECT max(version) FROM meta.schema_migrations))::text || ',"tables":{' || array_to_string(parts, ',') || '}}';
END $$;

CREATE OR REPLACE FUNCTION plat._backup_store(p_tenant_id uuid, p_automatic boolean) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid; v_doc text := plat._backup_doc(p_tenant_id);
BEGIN
    INSERT INTO core.tenant_backups (tenant_id, automatic, doc, row_count)
    VALUES (p_tenant_id, p_automatic, v_doc, (SELECT coalesce(sum(json_array_length(value)), 0) FROM json_each(v_doc::json -> 'tables')))
    RETURNING id INTO v_id;
    DELETE FROM core.tenant_backups WHERE tenant_id = p_tenant_id AND id NOT IN (
        SELECT id FROM core.tenant_backups WHERE tenant_id = p_tenant_id ORDER BY created_at DESC, id DESC LIMIT (SELECT keep FROM core.backup_settings));
    RETURN v_id;
END $$;
REVOKE EXECUTE ON FUNCTION plat._backup_doc(uuid), plat._backup_store(uuid, boolean) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.tenant_backup_doc(p_tenant_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v text;
BEGIN
    PERFORM plat._require_admin();
    v := plat._backup_doc(p_tenant_id);
    PERFORM plat._audit('platform.backup_downloaded', p_tenant_id, '{"source":"now"}');
    RETURN v;
END $$;

CREATE OR REPLACE FUNCTION plat.backup_doc(p_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b core.tenant_backups%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    SELECT * INTO b FROM core.tenant_backups WHERE id = p_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Backup not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM plat._audit('platform.backup_downloaded', b.tenant_id, jsonb_build_object('source', 'stored', 'takenAt', b.created_at));
    RETURN b.doc;
END $$;

CREATE OR REPLACE FUNCTION plat.backup_create(p_tenant_id uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v uuid;
BEGIN
    PERFORM plat._require_admin();
    v := plat._backup_store(p_tenant_id, false);
    PERFORM plat._audit('platform.backup_created', p_tenant_id, '{}');
    RETURN v;
END $$;

CREATE OR REPLACE FUNCTION plat.backup_settings_save(p_enabled boolean, p_every_hours int, p_keep int) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    UPDATE core.backup_settings SET enabled = p_enabled, every_hours = p_every_hours, keep = p_keep, updated_at = now();
    PERFORM plat._audit('platform.backup_settings', NULL, jsonb_build_object('enabled', p_enabled, 'everyHours', p_every_hours, 'keep', p_keep));
END $$;

CREATE OR REPLACE FUNCTION plat.backups_overview() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN jsonb_build_object(
        'settings', (SELECT jsonb_build_object('enabled', enabled, 'everyHours', every_hours, 'keep', keep) FROM core.backup_settings),
        'databaseBytes', pg_database_size(current_database()),
        'backupBytes', pg_total_relation_size('core.tenant_backups'),
        'restaurants', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'status', t.status, 'backups',
              (SELECT coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'at', b.created_at, 'automatic', b.automatic, 'rows', b.row_count,
                        'bytes', pg_column_size(b.doc)) ORDER BY b.created_at DESC), '[]') FROM core.tenant_backups b WHERE b.tenant_id = t.id)) ORDER BY t.name), '[]')
            FROM core.tenants t));
END $$;

-- Called by the API's timer, without an admin. Returns the restaurant it backed up, or NULL when nothing is due.
CREATE OR REPLACE FUNCTION sys.backups_run_due() RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s core.backup_settings%ROWTYPE; v uuid;
BEGIN
    SELECT * INTO s FROM core.backup_settings WHERE enabled FOR UPDATE SKIP LOCKED;       -- one at a time
    IF NOT FOUND THEN RETURN NULL; END IF;
    v := sys.backups_next_due('{}');
    IF v IS NOT NULL THEN PERFORM plat._backup_store(v, true); END IF;
    RETURN v;
END $$;

-- The restaurant most overdue for an automatic backup (never backed up first), leaving out p_skip.
CREATE OR REPLACE FUNCTION sys.backups_next_due(p_skip uuid[]) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT t.id FROM core.backup_settings s, core.tenants t
      LEFT JOIN LATERAL (SELECT max(b.created_at) AS at FROM core.tenant_backups b
                          WHERE b.tenant_id = t.id AND b.automatic) last ON true
     WHERE s.enabled AND t.status <> 'closed' AND t.id <> ALL (coalesce(p_skip, '{}'))
       AND (last.at IS NULL OR last.at <= now() - make_interval(hours => s.every_hours))
     ORDER BY last.at NULLS FIRST, t.id
     LIMIT 1
$$;

-- Back up one restaurant if it is still due. One at a time across API servers.
CREATE OR REPLACE FUNCTION sys.backups_run_for(p_tenant_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s core.backup_settings%ROWTYPE;
BEGIN
    SELECT * INTO s FROM core.backup_settings WHERE enabled FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM core.tenant_backups b WHERE b.tenant_id = p_tenant_id AND b.automatic
                AND b.created_at > now() - make_interval(hours => s.every_hours))
       OR NOT EXISTS (SELECT 1 FROM core.tenants t WHERE t.id = p_tenant_id AND t.status <> 'closed') THEN
        RETURN false;
    END IF;
    PERFORM plat._backup_store(p_tenant_id, true);
    RETURN true;
END $$;

COMMIT;
