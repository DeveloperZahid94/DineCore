-- =============================================================================
-- Photos and 3D models: what the clean-up keeps, and the storage limit (V040, R__85).
-- Run AS THE API ROLE. Leaves no data.
--   * every place that points to a file keeps it: a menu item's photo and 3D model
--     (archived items too), a payment QR code, the logo, and another restaurant's row
--     that points into this folder
--   * one restaurant's list never holds another restaurant's own files
--   * an unknown restaurant is reported as not existing, with nothing in use
--   * the limit comes from the plan; a waiter (no menu.manage) cannot read it
--   * the console functions need a signed-in platform admin; the helpers are out of reach
--   * the daily job is handed out once, then not again the same day
--   * GUARD: a column that looks like it holds a /media/ URL must be in plat._media_in_use
-- The clean-up itself (the disk side) is tested in apps/api (media-store.spec.ts) and
-- over HTTP in tools/e2e/api-flow.mjs.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; r jsonb; v_cat uuid; v_item uuid; v_old uuid; v_wallet uuid; v_ali uuid; v_ver int;
    v_names text[]; stmt text; missing text;
    f1 text := gen_random_uuid() || '.webp';   -- a's dish photo
    f2 text := gen_random_uuid() || '.glb';    -- a's dish 3D model
    f3 text := gen_random_uuid() || '.webp';   -- a's archived dish
    f4 text := gen_random_uuid() || '.webp';   -- a's payment QR
    f5 text := gen_random_uuid() || '.webp';   -- a's logo
    f6 text := gen_random_uuid() || '.webp';   -- in a's folder, used by b's dish
    g1 text := gen_random_uuid() || '.webp';   -- b's own photo
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Photo Cafe', 'photo-cafe-t34', 'PKR', 'Pa', 'pa@t034.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T34', 'other-t34', 'USD', 'Ob', 'ob@t034.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');

    -- Restaurant A points to its files from every place that can.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_cat := app.category_create('Mains', NULL, 1);
    PERFORM app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Karahi', 'basePrice', '1000',
        'imageUrl', '/media/' || a.tenant_id || '/' || f1, 'modelUrl', '/media/' || a.tenant_id || '/' || f2));
    r := app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Old dish', 'basePrice', '500',
        'imageUrl', '/media/' || a.tenant_id || '/' || f3));
    v_old := (r->>'id')::uuid;
    PERFORM app.menu_item_archive(v_old, (r->>'version')::int);
    v_wallet := (app.money_account_save(NULL, NULL, jsonb_build_object('name', 'Wallet', 'kind', 'wallet',
                 'openingDate', current_date))->>'id')::uuid;
    PERFORM app.pay_option_save(NULL, NULL, jsonb_build_object('label', 'Wallet', 'accountId', v_wallet, 'accountNumber', '0300',
        'qrUrl', '/media/' || a.tenant_id || '/' || f4));
    SELECT t.version INTO v_ver FROM app.tenant_get() t;
    PERFORM app.tenant_update(v_ver, 'Photo Cafe', 'PKR', 'en', '/media/' || a.tenant_id || '/' || f5);

    -- The plan's limit; a waiter cannot read it.
    IF app.media_limit_mb() IS DISTINCT FROM 500 THEN RAISE EXCEPTION 'FAIL 1: limit %', app.media_limit_mb(); END IF;
    r := app.staff_invite('ali@t034.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t34-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t34-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.media_limit_mb(); RAISE EXCEPTION 'FAIL 2: a waiter read the storage limit';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- Restaurant B: its own photo, and a dish that points into A's folder.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    v_cat := app.category_create('Mains', NULL, 1);
    PERFORM app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Borrowed', 'basePrice', '9',
        'imageUrl', '/media/' || a.tenant_id || '/' || f6));
    PERFORM app.menu_item_save(NULL, NULL, jsonb_build_object('categoryId', v_cat, 'name', 'Own', 'basePrice', '9',
        'imageUrl', '/media/' || b.tenant_id || '/' || g1));
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);

    -- 3. A's list: everything that points into its folder, and nothing of B's own.
    r := sys.media_in_use(a.tenant_id);
    IF NOT (r->>'exists')::boolean THEN RAISE EXCEPTION 'FAIL 3: restaurant A not found'; END IF;
    v_names := ARRAY(SELECT jsonb_array_elements_text(r->'names'));
    IF NOT (v_names @> ARRAY[f1, f2, f3, f4, f5, f6]) THEN
        RAISE EXCEPTION 'FAIL 4: a used file is missing from the list (would be deleted): % of %', v_names, ARRAY[f1, f2, f3, f4, f5, f6];
    END IF;
    IF g1 = ANY (v_names) THEN RAISE EXCEPTION 'FAIL 5: B''s own file is in A''s list'; END IF;

    -- 4. B's list holds its own photo only.
    v_names := ARRAY(SELECT jsonb_array_elements_text(sys.media_in_use(b.tenant_id)->'names'));
    IF v_names <> ARRAY[g1] THEN RAISE EXCEPTION 'FAIL 6: B''s list %', v_names; END IF;

    -- 5. A restaurant that does not exist: nothing in use, and said so.
    r := sys.media_in_use(gen_random_uuid());
    IF (r->>'exists')::boolean OR jsonb_array_length(r->'names') <> 0 THEN RAISE EXCEPTION 'FAIL 7: unknown restaurant %', r; END IF;
    PERFORM sys.media_cleaned(gen_random_uuid(), 3, 100);           -- no restaurant: nothing written, no error

    -- 6. The console needs a signed-in platform admin (a restaurant's owner is not one).
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    FOREACH stmt IN ARRAY ARRAY[
        format('SELECT plat.media_overview(%L)', a.tenant_id),
        format('SELECT plat.media_in_use(%L)', a.tenant_id),
        format('SELECT plat.media_cleaned(%L, 1, 1)', a.tenant_id),
        'SELECT plat.media_settings_get()',
        'SELECT plat.media_settings_save(''on'')'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 8: allowed without a platform admin: %', stmt;
        EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
        END;
    END LOOP;
    FOREACH stmt IN ARRAY ARRAY[
        format('SELECT plat._media_in_use(%L)', a.tenant_id),
        'SELECT plat._media_settings_doc()'
    ] LOOP
        BEGIN
            EXECUTE stmt;
            RAISE EXCEPTION 'FAIL 9: helper reachable by the API: %', stmt;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;

    -- 7. The daily job: once handed out, not again the same day.
    PERFORM sys.media_sweep_claim();
    IF sys.media_sweep_claim() IS NOT NULL THEN RAISE EXCEPTION 'FAIL 10: the daily clean-up was handed out twice'; END IF;

    -- 8. GUARD: every text column whose name suggests a file is known to the clean-up.
    --    A new one must be added to plat._media_in_use (R__85) and to this list,
    --    or the clean-up would delete the files it points to.
    SELECT string_agg(c.relname || '.' || k.attname, ', ') INTO missing
      FROM pg_class c JOIN pg_attribute k ON k.attrelid = c.oid AND k.attnum > 0 AND NOT k.attisdropped
     WHERE c.relnamespace = 'core'::regnamespace AND c.relkind = 'r'
       AND format_type(k.atttypid, k.atttypmod) IN ('text', 'jsonb', 'character varying')
       AND k.attname ~ '(url|image|photo|logo|model|picture|avatar|file|media|qr)'
       AND c.relname || '.' || k.attname NOT IN ('menu_items.image_url', 'menu_items.model_url', 'pay_options.qr_url', 'tenants.logo_url');
    IF missing IS NOT NULL THEN
        RAISE EXCEPTION 'FAIL 11: % may hold /media/ files: add it to plat._media_in_use (R__85) and to this test', missing;
    END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
