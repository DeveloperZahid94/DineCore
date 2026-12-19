-- =============================================================================
-- Session control (V033, R__20, R__30). Run AS THE API ROLE. Leaves no data.
--   * a second sign-in while the first is in use is refused with 'session_active'
--     (naming the other device); confirmed, it ends the first sign-in
--   * the ended device cannot refresh ('session_replaced'); its session reads 'replaced'
--   * tokens carry the session id; refresh keeps it
--   * the restaurant can turn one-device off and set an idle limit (claims carry it)
--   * bad limits and stale versions are refused; waiters cannot change the rules;
--     another restaurant neither sees nor changes them
--   * logout and a password change end sessions
--   * disabling or removing a staff member ends their sessions at once
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; c record; r jsonb; v_ver int; v_ali uuid;
    v_hint text; v_detail text;
    s1 uuid; s2 uuid; s3 uuid; s4 uuid; s5 uuid; v_bo uuid;
    h1 bytea := sha256('t026-1'); h2 bytea := sha256('t026-2'); h3 bytea := sha256('t026-3');
    h4 bytea := sha256('t026-4'); h5 bytea := sha256('t026-5'); h6 bytea := sha256('t026-6');
    v_exp timestamptz := now() + interval '7 days';
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Door Cafe', 'door-cafe-t26', 'PKR', 'Da', 'da@t026.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T26', 'other-t26', 'USD', 'Ob', 'ob@t026.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');

    -- 1. First sign-in carries its session id; no idle limit yet.
    SELECT * INTO c FROM sys.auth_login_complete(a.user_id, true, h1, v_exp, '10.0.0.1', 'Chrome on Windows');
    s1 := c.session_id;
    IF s1 IS NULL OR c.idle_minutes IS NOT NULL THEN RAISE EXCEPTION 'FAIL 1: claims %', c; END IF;
    IF sys.auth_session_state(s1) <> 'active' THEN RAISE EXCEPTION 'FAIL 2: first session not active'; END IF;

    -- 2. Second device: refused, naming the first one. Nothing changes.
    BEGIN
        PERFORM sys.auth_login_complete(a.user_id, true, h2, v_exp, '10.0.0.2', 'Safari on iPhone');
        RAISE EXCEPTION 'FAIL 3: second device signed in without asking';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_detail = PG_EXCEPTION_DETAIL;
    END;
    IF v_hint <> 'session_active' OR v_detail::jsonb->>'device' <> 'Chrome on Windows' OR v_detail::jsonb->>'lastSeen' IS NULL THEN
        RAISE EXCEPTION 'FAIL 4: % %', v_hint, v_detail;
    END IF;
    IF sys.auth_session_state(s1) <> 'active' THEN RAISE EXCEPTION 'FAIL 5: refused sign-in ended the first one'; END IF;

    -- 3. Confirmed: the first sign-in ends, the new one works.
    SELECT * INTO c FROM sys.auth_login_complete(a.user_id, true, h2, v_exp, '10.0.0.2', 'Safari on iPhone', true);
    s2 := c.session_id;
    IF s2 IS NULL OR s2 = s1 THEN RAISE EXCEPTION 'FAIL 6: new session %', s2; END IF;
    IF sys.auth_session_state(s1) <> 'replaced' OR sys.auth_session_state(s2) <> 'active' THEN
        RAISE EXCEPTION 'FAIL 7: states % %', sys.auth_session_state(s1), sys.auth_session_state(s2);
    END IF;
    v_hint := NULL;
    BEGIN
        PERFORM sys.auth_rotate_session(h1, h3, v_exp, NULL, 'old');
        RAISE EXCEPTION 'FAIL 8: replaced device refreshed';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    END;
    IF v_hint IS DISTINCT FROM 'session_replaced' THEN RAISE EXCEPTION 'FAIL 9: hint %', v_hint; END IF;

    -- 4. Refresh keeps the session id.
    SELECT * INTO c FROM sys.auth_rotate_session(h2, h3, v_exp, NULL, 'Safari on iPhone');
    IF c.session_id IS DISTINCT FROM s2 THEN RAISE EXCEPTION 'FAIL 10: refresh changed session % -> %', s2, c.session_id; END IF;

    -- 5. The rules: defaults, then idle 30 minutes and several devices allowed.
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    SELECT * INTO c FROM app.security_settings_get();
    IF c.idle_minutes IS NOT NULL OR NOT c.one_device THEN RAISE EXCEPTION 'FAIL 11: defaults %', c; END IF;
    v_ver := c.version;
    BEGIN PERFORM app.security_settings_update(v_ver, 1, true); RAISE EXCEPTION 'FAIL 12: 1 minute accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.security_settings_update(v_ver, 1000, true); RAISE EXCEPTION 'FAIL 13: 1000 minutes accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.security_settings_update(v_ver - 1, 30, false); RAISE EXCEPTION 'FAIL 14: stale version accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;
    v_ver := app.security_settings_update(v_ver, 30, false);
    SELECT * INTO c FROM app.security_settings_get();
    IF c.idle_minutes <> 30 OR c.one_device OR c.version <> v_ver THEN RAISE EXCEPTION 'FAIL 15: saved %', c; END IF;
    IF (SELECT version FROM app.tenant_get()) <> v_ver THEN RAISE EXCEPTION 'FAIL 16: restaurant version not shared'; END IF;

    -- A waiter can neither read nor change them.
    r := app.staff_invite('ali@t026.test', 'Ali Raza', 'waiter', ARRAY[a.branch_id], sha256('t26-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t26-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM set_config('app.user_id', v_ali::text, true);
    BEGIN PERFORM app.security_settings_get(); RAISE EXCEPTION 'FAIL 17: waiter read the rules';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    BEGIN PERFORM app.security_settings_update(v_ver, NULL, true); RAISE EXCEPTION 'FAIL 18: waiter changed the rules';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;

    -- Another restaurant sees its own (default) rules and cannot touch ours.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    SELECT * INTO c FROM app.security_settings_get();
    IF c.idle_minutes IS NOT NULL OR NOT c.one_device THEN RAISE EXCEPTION 'FAIL 19: other restaurant sees ours %', c; END IF;
    PERFORM app.security_settings_update(c.version, 5, true);
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    SELECT * INTO c FROM app.security_settings_get();
    IF c.idle_minutes <> 30 OR c.one_device THEN RAISE EXCEPTION 'FAIL 20: other restaurant changed ours %', c; END IF;
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);

    -- 6. One-device off: a second sign-in just works, and both carry the idle limit.
    SELECT * INTO c FROM sys.auth_login_complete(a.user_id, true, h4, v_exp, '10.0.0.3', 'Firefox on Linux');
    s3 := c.session_id;
    IF c.idle_minutes <> 30 THEN RAISE EXCEPTION 'FAIL 21: idle limit not in claims %', c; END IF;
    IF sys.auth_session_state(s2) <> 'active' OR sys.auth_session_state(s3) <> 'active' THEN
        RAISE EXCEPTION 'FAIL 22: both devices should be signed in';
    END IF;
    SELECT * INTO c FROM sys.auth_rotate_session(h3, h5, v_exp, NULL, 'Safari on iPhone');
    IF c.idle_minutes <> 30 OR c.session_id <> s2 THEN RAISE EXCEPTION 'FAIL 23: refresh claims %', c; END IF;

    -- 7. Logout ends that sign-in only.
    PERFORM sys.auth_revoke_session(h4);
    IF sys.auth_session_state(s3) <> 'ended' OR sys.auth_session_state(s2) <> 'active' THEN
        RAISE EXCEPTION 'FAIL 24: logout states % %', sys.auth_session_state(s3), sys.auth_session_state(s2);
    END IF;

    -- 8. A password change ends every other sign-in and opens a new one.
    SELECT * INTO c FROM sys.auth_change_password(a.user_id, '$argon2id$v=19$m=65536,t=3,p=4$z', h6, v_exp, NULL, 'Edge on Windows');
    s4 := c.session_id;
    IF s4 IS NULL OR sys.auth_session_state(s4) <> 'active' OR sys.auth_session_state(s2) <> 'ended' THEN
        RAISE EXCEPTION 'FAIL 25: password change states % %', s4, sys.auth_session_state(s2);
    END IF;

    -- 9. A session id nobody issued reads as ended.
    IF sys.auth_session_state(gen_random_uuid()) <> 'ended' THEN RAISE EXCEPTION 'FAIL 26: unknown session'; END IF;

    -- 10. Disabling a staff member ends their sign-in now, not when the access token expires.
    SELECT * INTO c FROM sys.auth_login_complete(v_ali, true, sha256('t026-ali-1'), v_exp, '10.0.0.4', 'Waiter phone');
    s5 := c.session_id;
    IF sys.auth_session_state(s5) <> 'active' THEN RAISE EXCEPTION 'FAIL 27: waiter session not active'; END IF;
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    SELECT e INTO r FROM jsonb_array_elements(app.staff_list()) e WHERE (e->>'id')::uuid = v_ali;
    PERFORM app.staff_update(v_ali, (r->>'version')::int, 'Ali Raza', NULL, 'waiter', ARRAY[a.branch_id], 'disabled');
    IF sys.auth_session_state(s5) <> 'ended' THEN RAISE EXCEPTION 'FAIL 28: disabled waiter still signed in'; END IF;

    -- 11. Removing a staff member ends their sign-in too.
    r := app.staff_invite('bo@t026.test', 'Bo Cook', 'waiter', ARRAY[a.branch_id], sha256('t26-bo'), now() + interval '1 day');
    v_bo := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t26-bo'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    SELECT * INTO c FROM sys.auth_login_complete(v_bo, true, sha256('t026-bo-1'), v_exp, '10.0.0.5', 'Kitchen tablet');
    s5 := c.session_id;
    SELECT e INTO r FROM jsonb_array_elements(app.staff_list()) e WHERE (e->>'id')::uuid = v_bo;
    PERFORM app.staff_archive(v_bo, (r->>'version')::int);
    IF sys.auth_session_state(s5) <> 'ended' THEN RAISE EXCEPTION 'FAIL 29: removed staff member still signed in'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
