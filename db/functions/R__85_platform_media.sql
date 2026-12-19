-- =============================================================================
-- Photos and 3D models: storage limit and clean-up (V040). Repeatable.
-- Run as dinecore_owner. Platform admins only, except the sys.* calls the API's
-- daily job makes.
--
-- The files live on the API's disk, one folder per restaurant (MediaStore). The
-- database knows which of them are still used; the API deletes only files that are
-- (1) named the way MediaStore names them, (2) older than 24 hours and (3) not in
-- the list below. See docs/DEPLOYMENT.md, "Photos and 3D models".
--
--   plat._media_in_use      the file names something still points to
--   plat.media_overview     the restaurant's limit, the automatic mode, the last clean-up
--   plat.media_in_use       the list, for a clean-up started from the console
--   plat.media_cleaned      the console's clean-up deleted files: into the audit log
--   plat.media_settings_get / plat.media_settings_save   the automatic clean-up
--   sys.media_sweep_claim   the API's daily job: is a run due (once a day, one server)
--   sys.media_in_use        the list for the daily job, and whether the restaurant exists
--   sys.media_cleaned       the daily job deleted files: into the audit log
--
-- A NEW COLUMN THAT HOLDS A /media/ URL MUST BE ADDED TO plat._media_in_use, or the
-- clean-up deletes its files. db/tests/T033 fails until it is.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Every file name (uuid.webp / uuid.glb) in this restaurant's folder that is still used:
--   * by a menu item (photo or 3D model; archived items too, they can come back),
--     a payment QR code or the restaurant's logo, in ANY restaurant's rows;
--   * or by one of its stored backups, which hold rows but not files: a restore
--     needs the files still on disk.
CREATE OR REPLACE FUNCTION plat._media_in_use(p_tenant uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    WITH prefix AS (SELECT '/media/' || p_tenant::text || '/' AS p),
    urls AS (
        SELECT m.image_url AS u FROM core.menu_items m, prefix WHERE m.image_url LIKE prefix.p || '%'
        UNION ALL
        SELECT m.model_url FROM core.menu_items m, prefix WHERE m.model_url LIKE prefix.p || '%'
        UNION ALL
        SELECT o.qr_url FROM core.pay_options o, prefix WHERE o.qr_url LIKE prefix.p || '%'
        UNION ALL
        SELECT t.logo_url FROM core.tenants t, prefix WHERE t.logo_url LIKE prefix.p || '%'
    )
    SELECT coalesce(array_agg(DISTINCT x.n ORDER BY x.n), '{}')
      FROM (SELECT substr(urls.u, length(prefix.p) + 1) AS n FROM urls, prefix
            UNION
            -- Any MediaStore-style name anywhere in a stored backup counts: keeping too much is safe.
            SELECT m[1] FROM core.tenant_backups b
                 CROSS JOIN LATERAL regexp_matches(b.doc,
                     '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|glb))', 'g') AS m
             WHERE b.tenant_id = p_tenant) x
     WHERE x.n <> ''
$$;
REVOKE EXECUTE ON FUNCTION plat._media_in_use(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat._media_settings_doc() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT jsonb_build_object('autoMode', s.auto_mode, 'lastRunAt', s.last_run_at) FROM core.media_settings s $$;
REVOKE EXECUTE ON FUNCTION plat._media_settings_doc() FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Console
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION plat.media_overview(p_tenant uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_limit int;
BEGIN
    PERFORM plat._require_admin();
    SELECT p.max_media_mb INTO v_limit FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id WHERE t.id = p_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404'; END IF;
    RETURN jsonb_build_object(
        'limitMb', v_limit,
        'settings', plat._media_settings_doc(),
        'lastCleanup', (SELECT jsonb_build_object('at', a.created_at, 'files', a.data->'files', 'bytes', a.data->'bytes',
                                                  'trigger', a.data->>'trigger',
                                                  'by', (SELECT pa.email FROM core.platform_admins pa WHERE pa.id = a.actor_id))
                          FROM core.audit_logs a
                         WHERE a.tenant_id = p_tenant AND a.action = 'platform.media_cleanup'
                         ORDER BY a.created_at DESC LIMIT 1));
END $$;

CREATE OR REPLACE FUNCTION plat.media_in_use(p_tenant uuid) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    IF NOT EXISTS (SELECT 1 FROM core.tenants WHERE id = p_tenant) THEN
        RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404';
    END IF;
    RETURN plat._media_in_use(p_tenant);
END $$;

CREATE OR REPLACE FUNCTION plat.media_cleaned(p_tenant uuid, p_files int, p_bytes bigint) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    IF NOT EXISTS (SELECT 1 FROM core.tenants WHERE id = p_tenant) THEN
        RAISE EXCEPTION 'Restaurant not found' USING ERRCODE = 'DC404';
    END IF;
    PERFORM plat._audit('platform.media_cleanup', p_tenant,
        jsonb_build_object('files', greatest(coalesce(p_files, 0), 0), 'bytes', greatest(coalesce(p_bytes, 0), 0), 'trigger', 'manual'));
END $$;

CREATE OR REPLACE FUNCTION plat.media_settings_get() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN plat._media_settings_doc();
END $$;

CREATE OR REPLACE FUNCTION plat.media_settings_save(p_auto_mode text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    IF p_auto_mode IS NULL OR p_auto_mode NOT IN ('off', 'report', 'on') THEN
        RAISE EXCEPTION 'Choose off, report or on' USING ERRCODE = 'DC400', HINT = 'auto_mode';
    END IF;
    UPDATE core.media_settings SET auto_mode = p_auto_mode, updated_at = now();
    PERFORM plat._audit('platform.media_settings', NULL, jsonb_build_object('autoMode', p_auto_mode));
    RETURN plat._media_settings_doc();
END $$;

-- -----------------------------------------------------------------------------
-- The API's daily job (no admin signed in)
-- -----------------------------------------------------------------------------
-- 'report' or 'on' when a run is due, and marks it taken; NULL otherwise. Several API
-- servers, or a restart, still give one run a day.
CREATE OR REPLACE FUNCTION sys.media_sweep_claim() RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.media_settings SET last_run_at = now()
     WHERE auto_mode <> 'off' AND (last_run_at IS NULL OR last_run_at < now() - interval '20 hours')
    RETURNING auto_mode
$$;

-- One statement, one snapshot: whether the restaurant exists and what it still uses.
CREATE OR REPLACE FUNCTION sys.media_in_use(p_tenant uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object('exists', EXISTS (SELECT 1 FROM core.tenants WHERE id = p_tenant),
                              'names', to_jsonb(plat._media_in_use(p_tenant)))
$$;

CREATE OR REPLACE FUNCTION sys.media_cleaned(p_tenant uuid, p_files int, p_bytes bigint) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.audit_logs (tenant_id, actor_type, actor_id, action, entity_type, entity_id, data, ip, request_id)
    SELECT t.id, 'system', NULL, 'platform.media_cleanup', 'tenant', t.id,
           jsonb_build_object('files', greatest(coalesce(p_files, 0), 0), 'bytes', greatest(coalesce(p_bytes, 0), 0), 'trigger', 'automatic'),
           core.ctx_ip(), core.ctx_request_id()
      FROM core.tenants t WHERE t.id = p_tenant
$$;

COMMIT;
