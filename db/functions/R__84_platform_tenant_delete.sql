-- =============================================================================
-- Deleting a restaurant for good, and putting it back from its backup (V035).
-- Repeatable. Run as dinecore_owner. Platform admins only.
--
--   plat.tenant_delete_start   checks the typed name, takes the backup, closes the
--                              restaurant (everyone signed out, nobody back in) and
--                              notes how many rows the backup holds
--   plat.tenant_delete_file    the API notes the SHA-256 of the file it sent
--   plat.tenant_delete_finish  deletes every row, only if the admin's browser sends
--                              back that same SHA-256 (the file arrived whole) and
--                              nothing changed since the backup
--   plat.tenant_delete_cancel  changed your mind: open again as it was
--   plat.tenant_restore        the backup file, uploaded again
--
-- Photos and 3D models live on disk (one folder per restaurant): the API puts them
-- into the file, removes the folder after the delete and writes it back on restore.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Tables ordered parents first, from the real foreign keys (self-references ignored).
CREATE OR REPLACE FUNCTION plat._tables_parents_first(p_names text[]) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_left text[] := p_names; v_done text[] := '{}'; v_ready text[];
BEGIN
    WHILE cardinality(v_left) > 0 LOOP
        SELECT array_agg(t ORDER BY t) INTO v_ready FROM unnest(v_left) t
         WHERE NOT EXISTS (
               SELECT 1 FROM pg_constraint k JOIN pg_class p ON p.oid = k.confrelid
                WHERE k.contype = 'f' AND k.conrelid = format('core.%I', t)::regclass AND k.confrelid <> k.conrelid
                  AND p.relnamespace = 'core'::regnamespace AND p.relname::text = ANY (v_left));
        IF v_ready IS NULL THEN RAISE EXCEPTION 'Cannot order the tables %', v_left; END IF;
        v_done := v_done || v_ready;
        v_left := ARRAY(SELECT unnest(v_left) EXCEPT SELECT unnest(v_ready));
    END LOOP;
    RETURN v_done;
END $$;

-- Rows a backup of this restaurant would hold right now.
CREATE OR REPLACE FUNCTION plat._backup_row_count(p_tenant uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t record; n bigint; v_total bigint := 0;
BEGIN
    FOR t IN SELECT * FROM plat._backup_tables() LOOP
        EXECUTE format('SELECT count(*) FROM core.%I WHERE %s', t.name, t.filter) INTO n USING p_tenant;
        v_total := v_total + n;
    END LOOP;
    RETURN v_total;
END $$;
REVOKE EXECUTE ON FUNCTION plat._tables_parents_first(text[]), plat._backup_row_count(uuid) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Delete
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION plat.tenant_delete_start(p_tenant uuid, p_confirm_name text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_admin uuid := plat._require_admin(); t core.tenants%ROWTYPE; v_before text; v_doc text; v_rows bigint;
BEGIN
    SELECT * INTO t FROM core.tenants WHERE id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404'; END IF;
    IF p_confirm_name IS NULL OR lower(trim(p_confirm_name)) <> lower(trim(t.name)) THEN
        RAISE EXCEPTION 'Type the restaurant''s name exactly as shown to confirm' USING ERRCODE = 'DC400', HINT = 'confirm_name';
    END IF;

    -- Starting again (the download failed)? Back to how it was, so the new backup shows it as it was.
    v_before := coalesce(t.settings->'deletion'->>'statusBefore', t.status);
    IF t.settings ? 'deletion' THEN
        UPDATE core.tenants SET status = v_before, settings = settings - 'deletion' WHERE id = p_tenant;
    END IF;

    -- Recorded before the backup, so the backup says who started the delete.
    PERFORM plat._audit('platform.tenant_delete_started', p_tenant, jsonb_build_object('name', t.name));
    v_doc := plat._backup_doc(p_tenant);
    v_rows := (SELECT coalesce(sum(json_array_length(value)), 0) FROM json_each(v_doc::json -> 'tables'));

    -- Closed: staff are signed out and cannot sign in, guests cannot order. Nothing changes from here.
    UPDATE core.tenants
       SET status = 'closed',
           settings = settings || jsonb_build_object('deletion', jsonb_build_object(
               'statusBefore', v_before, 'at', now(), 'by', v_admin, 'rows', v_rows))
     WHERE id = p_tenant;
    PERFORM core.end_sessions(u.id, 'tenant_closed') FROM core.users u WHERE u.tenant_id = p_tenant;
    RETURN jsonb_build_object('doc', v_doc, 'rows', v_rows, 'slug', t.slug, 'name', t.name);
END $$;

CREATE OR REPLACE FUNCTION plat.tenant_delete_file(p_tenant uuid, p_sha256 text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid file fingerprint' USING ERRCODE = 'DC400'; END IF;
    UPDATE core.tenants SET settings = jsonb_set(settings, '{deletion,sha256}', to_jsonb(p_sha256))
     WHERE id = p_tenant AND settings ? 'deletion';
    IF NOT FOUND THEN RAISE EXCEPTION 'This restaurant is not being deleted' USING ERRCODE = 'DC409', HINT = 'not_started'; END IF;
END $$;

CREATE OR REPLACE FUNCTION plat.tenant_delete_finish(p_tenant uuid, p_sha256 text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_admin uuid := plat._require_admin(); t core.tenants%ROWTYPE; d jsonb;
    v_name text; v_total bigint := 0; n bigint; v_filter text;
    v_tables text[];
BEGIN
    SELECT * INTO t FROM core.tenants WHERE id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404'; END IF;
    d := t.settings->'deletion';
    IF d IS NULL OR t.status <> 'closed' THEN
        RAISE EXCEPTION 'Start the delete again: the backup has to be downloaded first. Nothing was deleted.' USING ERRCODE = 'DC409', HINT = 'not_started';
    END IF;
    IF d->>'sha256' IS NULL OR d->>'sha256' <> lower(coalesce(p_sha256, '')) THEN
        RAISE EXCEPTION 'The backup file did not arrive complete. Nothing was deleted; start again.' USING ERRCODE = 'DC409', HINT = 'backup_mismatch';
    END IF;
    IF (d->>'at')::timestamptz < now() - interval '1 hour' THEN
        RAISE EXCEPTION 'That backup is over an hour old. Nothing was deleted; start again for a fresh one.' USING ERRCODE = 'DC409', HINT = 'expired';
    END IF;
    IF plat._backup_row_count(p_tenant) <> (d->>'rows')::bigint THEN
        RAISE EXCEPTION 'The restaurant changed after the backup was taken. Nothing was deleted; start again for a fresh backup.' USING ERRCODE = 'DC409', HINT = 'changed';
    END IF;

    -- Every table with the restaurant's rows (also the ones a backup leaves out), children first.
    SELECT array_agg(c.relname::text) INTO v_tables FROM pg_class c
     WHERE c.relnamespace = 'core'::regnamespace AND c.relkind = 'r'
       AND (c.relname IN ('tenants', 'order_counters', 'bill_counters', 'password_reset_tokens')
            OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped));

    PERFORM set_config('dinecore.tenant_rewrite', p_tenant::text, true);
    FOREACH v_name IN ARRAY (SELECT array_agg(x ORDER BY o DESC) FROM unnest(plat._tables_parents_first(v_tables)) WITH ORDINALITY AS u(x, o)) LOOP
        v_filter := CASE v_name
            WHEN 'tenants' THEN 'id = $1'
            WHEN 'order_counters' THEN 'branch_id IN (SELECT id FROM core.branches WHERE tenant_id = $1)'
            WHEN 'bill_counters' THEN 'branch_id IN (SELECT id FROM core.branches WHERE tenant_id = $1)'
            WHEN 'password_reset_tokens' THEN 'user_id IN (SELECT id FROM core.users WHERE tenant_id = $1)'
            ELSE 'tenant_id = $1' END;
        EXECUTE format('DELETE FROM core.%I WHERE %s', v_name, v_filter) USING p_tenant;
        GET DIAGNOSTICS n = ROW_COUNT;
        v_total := v_total + n;
    END LOOP;
    -- The SQL editor's undo copies of this restaurant's rows.
    DELETE FROM core.sql_changes WHERE scope_id = p_tenant;
    PERFORM set_config('dinecore.tenant_rewrite', '', true);

    -- Kept in the platform's own log (no restaurant to attach it to any more).
    PERFORM plat._audit_entity('platform.tenant_deleted', NULL, 'tenant', p_tenant,
        jsonb_build_object('name', t.name, 'slug', t.slug, 'rows', v_total, 'backupRows', (d->>'rows')::bigint, 'sha256', d->>'sha256'));
    RETURN jsonb_build_object('name', t.name, 'slug', t.slug, 'rows', v_total);
END $$;

CREATE OR REPLACE FUNCTION plat.tenant_delete_cancel(p_tenant uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t core.tenants%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    SELECT * INTO t FROM core.tenants WHERE id = p_tenant FOR UPDATE;
    IF NOT FOUND OR NOT t.settings ? 'deletion' THEN RETURN; END IF;
    UPDATE core.tenants SET status = t.settings->'deletion'->>'statusBefore', settings = settings - 'deletion' WHERE id = p_tenant;
    PERFORM plat._audit('platform.tenant_delete_cancelled', p_tenant, jsonb_build_object('status', t.settings->'deletion'->>'statusBefore'));
END $$;

-- -----------------------------------------------------------------------------
-- Restore from a backup file (format version 1 or 2; "media" is the API's part)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION plat.tenant_restore(p_doc text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_doc json; v_tables jsonb; v_tenant uuid; v_tenant_row jsonb; v_allowed text[]; v_bad text;
    v_name text; v_cols text; v_picks text; v_total bigint := 0; n bigint; c record;
    v_branches text[];
BEGIN
    PERFORM plat._require_admin();
    BEGIN
        v_doc := p_doc::json;
        v_tenant := (v_doc->>'tenantId')::uuid;
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'This is not a DineCore restaurant backup' USING ERRCODE = 'DC400', HINT = 'not_backup';
    END;
    IF v_doc->>'format' IS DISTINCT FROM 'dinecore-tenant-backup' OR coalesce(v_doc->>'version', '') NOT IN ('1', '2') OR v_tenant IS NULL THEN
        RAISE EXCEPTION 'This is not a DineCore restaurant backup' USING ERRCODE = 'DC400', HINT = 'not_backup';
    END IF;
    v_tables := (v_doc->'tables')::jsonb;
    IF jsonb_typeof(v_tables) IS DISTINCT FROM 'object' OR jsonb_array_length(coalesce(v_tables->'tenants', '[]')) <> 1
       OR v_tables->'tenants'->0->>'id' IS DISTINCT FROM v_tenant::text THEN
        RAISE EXCEPTION 'This backup is damaged: it has no restaurant in it' USING ERRCODE = 'DC400', HINT = 'not_backup';
    END IF;
    v_tenant_row := v_tables->'tenants'->0;

    -- What would clash.
    IF EXISTS (SELECT 1 FROM core.tenants WHERE id = v_tenant) THEN
        RAISE EXCEPTION '"%" is still here, so there is nothing to put back', v_tenant_row->>'name' USING ERRCODE = 'DC409', HINT = 'exists';
    END IF;
    IF (v_doc->>'migration') > (SELECT max(version) FROM meta.schema_migrations) THEN
        RAISE EXCEPTION 'This backup comes from a newer DineCore (database version %). Update this one first.', v_doc->>'migration' USING ERRCODE = 'DC409', HINT = 'newer';
    END IF;
    IF EXISTS (SELECT 1 FROM core.tenants WHERE slug = v_tenant_row->>'slug') THEN
        RAISE EXCEPTION 'Another restaurant now uses the web address "%". Nothing was restored.', v_tenant_row->>'slug' USING ERRCODE = 'DC409', HINT = 'slug_taken';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.subscription_plans WHERE code = v_doc->>'planCode') THEN
        RAISE EXCEPTION 'The plan "%" no longer exists. Create it again first.', v_doc->>'planCode' USING ERRCODE = 'DC409', HINT = 'plan_missing';
    END IF;
    SELECT string_agg(DISTINCT e->>'email', ', ') INTO v_bad FROM jsonb_array_elements(coalesce(v_tables->'users', '[]')) e
     WHERE e->>'archived_at' IS NULL AND EXISTS (SELECT 1 FROM core.users u WHERE u.email = e->>'email' AND u.archived_at IS NULL);
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'These staff emails now belong to someone else: %. Nothing was restored.', v_bad USING ERRCODE = 'DC409', HINT = 'email_taken';
    END IF;

    -- Only this restaurant's own tables and rows: a file cannot write anywhere else.
    v_allowed := ARRAY(SELECT name FROM plat._backup_tables());
    SELECT string_agg(k, ', ') INTO v_bad FROM jsonb_object_keys(v_tables) k WHERE NOT k = ANY (v_allowed);
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'This backup holds unknown tables: %', v_bad USING ERRCODE = 'DC400', HINT = 'not_backup'; END IF;
    v_branches := ARRAY(SELECT e->>'id' FROM jsonb_array_elements(coalesce(v_tables->'branches', '[]')) e);
    FOR v_name IN SELECT jsonb_object_keys(v_tables) LOOP
        IF jsonb_typeof(v_tables->v_name) <> 'array' THEN RAISE EXCEPTION 'This backup is damaged (%)', v_name USING ERRCODE = 'DC400', HINT = 'not_backup'; END IF;
        IF v_name IN ('order_counters', 'bill_counters') THEN
            IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_tables->v_name) e WHERE NOT (e->>'branch_id') = ANY (v_branches)) THEN
                RAISE EXCEPTION 'This backup holds rows of another restaurant (%)', v_name USING ERRCODE = 'DC400', HINT = 'foreign_rows';
            END IF;
        ELSIF v_name <> 'tenants' AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_tables->v_name) e WHERE e->>'tenant_id' IS DISTINCT FROM v_tenant::text) THEN
            RAISE EXCEPTION 'This backup holds rows of another restaurant (%)', v_name USING ERRCODE = 'DC400', HINT = 'foreign_rows';
        END IF;
    END LOOP;

    PERFORM set_config('dinecore.tenant_rewrite', v_tenant::text, true);
    BEGIN
        FOREACH v_name IN ARRAY plat._tables_parents_first(ARRAY(SELECT jsonb_object_keys(v_tables))) LOOP
            CONTINUE WHEN jsonb_array_length(v_tables->v_name) = 0;
            -- Columns added after the backup keep their defaults; ones dropped since are ignored.
            SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum),
                   string_agg(CASE WHEN v_name = 'tenants' AND a.attname = 'plan_id'
                                   THEN '(SELECT id FROM core.subscription_plans WHERE code = $2)'   -- plans have their own ids in each database
                                   ELSE 'r.' || quote_ident(a.attname) END, ', ' ORDER BY a.attnum)
              INTO v_cols, v_picks
              FROM pg_attribute a
             WHERE a.attrelid = format('core.%I', v_name)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
               AND a.attname IN (SELECT jsonb_object_keys(v_tables->v_name->0));
            EXECUTE format('INSERT INTO core.%I (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM jsonb_populate_recordset(NULL::core.%I, $1) r',
                           v_name, v_cols, v_picks, v_name)
              USING v_tables->v_name, v_doc->>'planCode';
            GET DIAGNOSTICS n = ROW_COUNT;
            v_total := v_total + n;
        END LOOP;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'Part of this backup already exists here (%). Nothing was restored.', SQLERRM USING ERRCODE = 'DC409', HINT = 'duplicate';
    END;
    PERFORM set_config('dinecore.tenant_rewrite', '', true);

    -- Counters behind numbered columns continue after the highest number now in use.
    -- (Found through the sequences the tables own, so no system tables are looked at.)
    FOR c IN SELECT s.oid::regclass AS seq, t.oid::regclass AS tbl, a.attname AS col
               FROM pg_class s
               JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass
               JOIN pg_class t ON t.oid = d.refobjid
               JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
              WHERE s.relkind = 'S' AND t.relnamespace = 'core'::regnamespace AND t.relname::text IN (SELECT jsonb_object_keys(v_tables)) LOOP
        EXECUTE format('SELECT setval(%L, greatest((SELECT max(%I) FROM %s), 1))', c.seq, c.col, c.tbl);
    END LOOP;

    PERFORM plat._audit('platform.tenant_restored', v_tenant, jsonb_build_object('takenAt', v_doc->>'takenAt', 'rows', v_total));
    RETURN jsonb_build_object('tenantId', v_tenant, 'name', v_tenant_row->>'name', 'slug', v_tenant_row->>'slug',
                              'status', v_tenant_row->>'status', 'rows', v_total, 'takenAt', v_doc->>'takenAt');
END $$;

COMMIT;
