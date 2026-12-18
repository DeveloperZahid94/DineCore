-- =============================================================================
-- Restaurant theme (R__30, R__40, R__41, R__70). Run AS THE API ROLE. Leaves no data.
-- The look is the platform's to choose (plat.tenant_theme_set); a restaurant cannot.
--   * no theme yet = NULL everywhere (the apps show the default)
--   * the owner's profile save keeps the theme and accent colour as they are, and
--     there is no way left to pass them (the old signatures are gone)
--   * without a platform admin, plat.tenant_theme_set is refused (owner included)
--   * another restaurant's save does not touch this one
-- What a platform admin sets reaching the staff app, QR page and guest menu is
-- tested over HTTP in tools/e2e/api-flow.mjs.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; t record; v_ver int; v_area uuid;
    v_qr text := 'qr29_' || replace(gen_random_uuid()::text, '-', '');
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Theme Cafe', 'theme-cafe-t29', 'PKR', 'Ta', 'ta@t029.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'Asia/Karachi');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T29', 'other-t29', 'USD', 'Ob', 'ob@t029.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    PERFORM app.table_create(a.branch_id, v_area, 'T1', 4, v_qr);

    -- 1. Nothing chosen yet.
    SELECT * INTO t FROM app.tenant_get();
    IF t.theme IS NOT NULL OR t.brand_color IS NOT NULL THEN RAISE EXCEPTION 'FAIL 1: new restaurant has a look %/%', t.theme, t.brand_color; END IF;
    IF sys.qr_resolve(v_qr)->>'theme' IS NOT NULL THEN RAISE EXCEPTION 'FAIL 2: qr theme %', sys.qr_resolve(v_qr); END IF;

    -- 2. The owner saves the profile: name and tagline change, the look cannot.
    v_ver := app.tenant_update(t.version, 'Theme Cafe Two', 'PKR', 'en', NULL, 'Fresh food');
    SELECT * INTO t FROM app.tenant_get();
    IF t.name <> 'Theme Cafe Two' OR t.tagline IS DISTINCT FROM 'Fresh food' OR t.version <> v_ver THEN RAISE EXCEPTION 'FAIL 3: saved %', t; END IF;
    IF t.theme IS NOT NULL OR t.brand_color IS NOT NULL THEN RAISE EXCEPTION 'FAIL 4: the save changed the look'; END IF;
    BEGIN
        PERFORM app.tenant_update(v_ver, 'Theme Cafe', 'PKR', 'en', '#12ab34', NULL, 'Fresh food', 'garden');
        RAISE EXCEPTION 'FAIL 5: the old way to set a theme still exists';
    EXCEPTION WHEN undefined_function THEN NULL;
    END;
    BEGIN
        PERFORM app.tenant_update(v_ver, 'Theme Cafe', 'PKR', 'en', '#12ab34', NULL, 'Fresh food');
        RAISE EXCEPTION 'FAIL 6: the old way to set an accent colour still exists';
    EXCEPTION WHEN undefined_function THEN NULL;
    END;

    -- 3. Only a platform admin can choose it: the owner (or a made-up admin id) cannot.
    BEGIN
        PERFORM plat.tenant_theme_set(a.tenant_id, 'garden', NULL);
        RAISE EXCEPTION 'FAIL 7: the owner set the theme';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    PERFORM set_config('app.platform_admin_id', gen_random_uuid()::text, true);
    BEGIN
        PERFORM plat.tenant_theme_set(a.tenant_id, 'garden', '#12ab34');
        RAISE EXCEPTION 'FAIL 8: an unknown platform admin set the theme';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    PERFORM set_config('app.platform_admin_id', '', true);
    IF (SELECT theme FROM app.tenant_get()) IS NOT NULL THEN RAISE EXCEPTION 'FAIL 9: refused change applied'; END IF;

    -- 4. Another restaurant's save stays its own.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    SELECT * INTO t FROM app.tenant_get();
    IF t.id <> b.tenant_id THEN RAISE EXCEPTION 'FAIL 10: other restaurant sees %', t.id; END IF;
    PERFORM app.tenant_update(t.version, 'Other T29 Renamed', 'USD', 'en', NULL, NULL);
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF (SELECT name FROM app.tenant_get()) <> 'Theme Cafe Two' THEN RAISE EXCEPTION 'FAIL 11: other restaurant changed ours'; END IF;
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
