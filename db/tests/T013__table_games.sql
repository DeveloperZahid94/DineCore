-- =============================================================================
-- Guest games switch. Run AS THE API ROLE. Leaves no data.
--   * stored per table (off by default), changed on edit, set for all at once
--   * the guest phone sees only its own table's setting
--   * another restaurant cannot change it
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; t jsonb;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_qr_games text := 'qr13g_' || v_rand || 'abc';
    v_qr_plain text := 'qr13p_' || v_rand || 'abc';
    v_area uuid; v_t_games uuid; v_t_plain uuid;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Game Cafe', 'game-cafe-t13', 'PKR', 'Ga', 'ga@t013.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T13', 'other-t13', 'USD', 'Ob', 'ob@t013.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_area := app.area_create(a.branch_id, 'Family hall', 1);
    v_t_games := app.table_create(a.branch_id, v_area, 'F1', 6, v_qr_games, false, true);
    v_t_plain := app.table_create(a.branch_id, v_area, 'P1', 2, v_qr_plain);

    -- 1. Stored per table, off by default.
    IF NOT (SELECT (x->>'gamesAllowed')::boolean FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x WHERE x->>'label' = 'F1')
       OR (SELECT (x->>'gamesAllowed')::boolean FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x WHERE x->>'label' = 'P1') THEN
        RAISE EXCEPTION 'FAIL 1: games switch not stored per table';
    END IF;

    -- 2. Editing a table without the switch keeps it; with it, changes it.
    SELECT x INTO t FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x WHERE x->>'label' = 'F1';
    PERFORM app.table_update(v_t_games, (t->>'version')::int, v_area, 'F1', 8, true);
    SELECT x INTO t FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x WHERE x->>'label' = 'F1';
    IF NOT (t->>'gamesAllowed')::boolean THEN RAISE EXCEPTION 'FAIL 2: edit without the switch turned games off'; END IF;
    PERFORM app.table_update(v_t_games, (t->>'version')::int, v_area, 'F1', 8, true, NULL, false);
    SELECT x INTO t FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x WHERE x->>'label' = 'F1';
    IF (t->>'gamesAllowed')::boolean THEN RAISE EXCEPTION 'FAIL 3: games not turned off'; END IF;

    -- 3. All tables at once.
    IF app.tables_set_games(a.branch_id, true) <> 2 THEN RAISE EXCEPTION 'FAIL 4: bulk on'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x WHERE NOT (x->>'gamesAllowed')::boolean) THEN
        RAISE EXCEPTION 'FAIL 5: a table was left off';
    END IF;
    PERFORM app.table_update(v_t_plain, (SELECT (x->>'version')::int FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') x
                                          WHERE x->>'label' = 'P1'), v_area, 'P1', 2, true, NULL, false);

    -- 4. Each guest phone sees its own table's setting.
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join(v_qr_games, sha256('t013-1'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t013-1'));
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    IF NOT (app.guest_session()->>'gamesAllowed')::boolean THEN RAISE EXCEPTION 'FAIL 6: guest at F1 should get games'; END IF;
    PERFORM sys.guest_join(v_qr_plain, sha256('t013-2'));
    SELECT * INTO g FROM sys.guest_resolve(sha256('t013-2'));
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    IF (app.guest_session()->>'gamesAllowed')::boolean THEN RAISE EXCEPTION 'FAIL 7: guest at P1 should not get games'; END IF;
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.guest_id', '', true);

    -- 5. Another restaurant cannot change it.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.tables_set_games(a.branch_id, false); RAISE EXCEPTION 'FAIL 8: cross-tenant bulk';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF app.tables_set_games(b.branch_id, true) <> 0 THEN RAISE EXCEPTION 'FAIL 9: touched another restaurant''s tables'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
