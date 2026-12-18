-- =============================================================================
-- Staff added with a temporary password, and passwords reset by a manager (R__31).
-- Run AS THE API ROLE. Leaves no data.
--   * a manager adds someone who can sign in at once, but must choose a password first
--   * an invitation never accepted can be activated with a temporary password
--   * a reset signs the person out everywhere and needs a new password at sign-in
--   * nobody resets their own, an equal or higher role, a switched-off person, or
--     someone in another restaurant; a waiter cannot reset anyone
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; c record; r jsonb;
    v_admin uuid; v_cook uuid; v_wait uuid; v_inv uuid; v_bm uuid; v_hint text;
    h text := '$argon2id$v=19$m=65536,t=3,p=4$temp';
    v_exp timestamptz := now() + interval '3 days';
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Key Cafe', 'key-cafe-t27', 'PKR', 'Ka', 'ka@t027.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T27', 'other-t27', 'USD', 'Ob', 'ob@t027.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    -- 1. Owner adds an Admin and a Chef with temporary passwords: active, must change.
    r := app.staff_create('adm@t027.test', 'Ayesha Admin', 'admin', '{}', h, v_exp);
    v_admin := (r->>'userId')::uuid;
    IF r->>'email' <> 'adm@t027.test' OR r->>'roleName' <> 'Restaurant Admin' OR r->>'tenantName' <> 'Key Cafe' THEN
        RAISE EXCEPTION 'FAIL 1: notice %', r;
    END IF;
    r := app.staff_create('Cook@T027.test ', 'Chef Cook', 'chef', ARRAY[a.branch_id], h, v_exp);
    v_cook := (r->>'userId')::uuid;
    SELECT x INTO r FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'id' = v_cook::text;
    IF r->>'status' <> 'active' OR NOT (r->>'temporaryPassword')::boolean OR r->>'email' <> 'cook@t027.test' THEN
        RAISE EXCEPTION 'FAIL 2: created chef %', r;
    END IF;
    SELECT * INTO c FROM sys.auth_login_complete(v_cook, true, sha256('t27-cook'), v_exp, NULL, 'x');
    IF NOT c.must_change_password THEN RAISE EXCEPTION 'FAIL 3: temporary password must be changed at sign-in'; END IF;

    -- Bad input.
    BEGIN PERFORM app.staff_create('nohash@t027.test', 'No Hash', 'chef', ARRAY[a.branch_id], NULL, v_exp); RAISE EXCEPTION 'FAIL 4: created without a password';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.staff_create('old@t027.test', 'Old Expiry', 'chef', ARRAY[a.branch_id], h, now() - interval '1 minute'); RAISE EXCEPTION 'FAIL 5: expired temporary password';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.staff_create('cook@t027.test', 'Twice', 'chef', ARRAY[a.branch_id], h, v_exp); RAISE EXCEPTION 'FAIL 6: same email twice';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    BEGIN PERFORM app.staff_create('own@t027.test', 'Second Owner', 'owner', '{}', h, v_exp); RAISE EXCEPTION 'FAIL 7: created an owner';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 2. An invitation never accepted: activate it with a temporary password.
    r := app.staff_invite('inv@t027.test', 'Ina Invited', 'waiter', ARRAY[a.branch_id], sha256('t27-inv'), v_exp);
    v_inv := (r->>'userId')::uuid;
    r := app.staff_reset_password(v_inv, h, v_exp);
    SELECT x INTO r FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'id' = v_inv::text;
    IF r->>'status' <> 'active' OR NOT (r->>'temporaryPassword')::boolean THEN RAISE EXCEPTION 'FAIL 8: activated %', r; END IF;
    BEGIN PERFORM sys.auth_accept_invite(sha256('t27-inv'), '$argon2id$v=19$m=65536,t=3,p=4$y'); RAISE EXCEPTION 'FAIL 9: old invitation still works';
    EXCEPTION WHEN OTHERS THEN IF SQLERRM LIKE 'FAIL%' THEN RAISE; END IF; END;

    -- 3. Reset someone signed in: signed out everywhere, new password needed.
    r := app.staff_invite('wt@t027.test', 'Wasim Waiter', 'waiter', ARRAY[a.branch_id], sha256('t27-wt'), v_exp);
    v_wait := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t27-wt'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    SELECT * INTO c FROM sys.auth_login_complete(v_wait, true, sha256('t27-wt-s'), v_exp, NULL, 'phone');
    IF c.must_change_password THEN RAISE EXCEPTION 'FAIL 10: own password flagged as temporary'; END IF;
    PERFORM app.staff_reset_password(v_wait, h, v_exp);
    IF sys.auth_session_state(c.session_id) = 'active' THEN RAISE EXCEPTION 'FAIL 11: still signed in after a reset'; END IF;
    SELECT * INTO c FROM sys.auth_login_complete(v_wait, true, sha256('t27-wt-s2'), v_exp, NULL, 'phone');
    IF NOT c.must_change_password THEN RAISE EXCEPTION 'FAIL 12: reset password not temporary'; END IF;

    -- 4. Limits for the owner: not their own; not someone switched off.
    BEGIN PERFORM app.staff_reset_password(a.user_id, h, v_exp); RAISE EXCEPTION 'FAIL 13: reset own password';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL; END;
    r := app.staff_invite('bm@t027.test', 'Bilal Manager', 'branch_manager', ARRAY[a.branch_id], sha256('t27-bm'), v_exp);
    v_bm := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t27-bm'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    SELECT x INTO r FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'id' = v_wait::text;
    PERFORM app.staff_update(v_wait, (r->>'version')::int, 'Wasim Waiter', NULL, 'waiter', ARRAY[a.branch_id], 'disabled');
    BEGIN PERFORM app.staff_reset_password(v_wait, h, v_exp); RAISE EXCEPTION 'FAIL 14: reset a switched-off person';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT; END;
    IF v_hint <> 'user_disabled' THEN RAISE EXCEPTION 'FAIL 15: hint %', v_hint; END IF;

    -- 5. The Admin may reset the chef and the manager, but not the owner or another Admin.
    PERFORM set_config('app.user_id', v_admin::text, true);
    PERFORM app.staff_reset_password(v_cook, h, v_exp);
    PERFORM app.staff_reset_password(v_bm, h, v_exp);
    BEGIN PERFORM app.staff_reset_password(a.user_id, h, v_exp); RAISE EXCEPTION 'FAIL 16: admin reset the owner';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.staff_create('adm2@t027.test', 'Second Admin', 'admin', '{}', h, v_exp);
    PERFORM set_config('app.user_id', v_admin::text, true);
    BEGIN PERFORM app.staff_reset_password((r->>'userId')::uuid, h, v_exp); RAISE EXCEPTION 'FAIL 17: admin reset another admin';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 6. The branch manager may reset a chef but not create an Admin; a chef cannot reset anyone.
    PERFORM set_config('app.user_id', v_bm::text, true);
    PERFORM app.staff_reset_password(v_cook, h, v_exp);
    BEGIN PERFORM app.staff_create('adm3@t027.test', 'Admin Three', 'admin', '{}', h, v_exp); RAISE EXCEPTION 'FAIL 18: manager created an admin';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM set_config('app.user_id', v_cook::text, true);
    BEGIN PERFORM app.staff_reset_password(v_inv, h, v_exp); RAISE EXCEPTION 'FAIL 19: chef reset a password';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- 7. Another restaurant can neither reset nor see our people.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.staff_reset_password(v_cook, h, v_exp); RAISE EXCEPTION 'FAIL 20: other restaurant reset our chef';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'id' = v_cook::text) THEN
        RAISE EXCEPTION 'FAIL 21: other restaurant sees our chef';
    END IF;

    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);
    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
