-- =============================================================================
-- Security smoke test. Run AS THE API ROLE (dinecore_app). Leaves no data.
--   psql "postgresql://dinecore_app:<pwd>@localhost:5433/dinecore" -f db/tests/T001__security_smoke.sql
-- Every check raises an exception on failure; success prints "ALL CHECKS PASSED".
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;


DO $$
DECLARE
    a record; b record; c record;
    v_ver int;
    h1 bytea := sha256('refresh-1'); h2 bytea := sha256('refresh-2'); h3 bytea := sha256('refresh-3');
    caught text;
BEGIN
    -- 1. The API role has no table access at all.
    BEGIN
        PERFORM 1 FROM core.users LIMIT 1;
        RAISE EXCEPTION 'FAIL 1: dinecore_app can read core.users';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- 2. ...and cannot call internal helpers.
    BEGIN
        PERFORM core.user_claims(gen_random_uuid());
        RAISE EXCEPTION 'FAIL 2: dinecore_app can call core.user_claims';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- 3. Register two restaurants.
    SELECT * INTO a FROM sys.auth_register_tenant('Alpha Grill', 'alpha-grill-t', 'USD', 'Alice', 'Alice@Alpha.test',
        '$argon2id$v=19$m=65536,t=3,p=4$test', 'Main', 'Asia/Karachi');
    SELECT * INTO b FROM sys.auth_register_tenant('Beta Cafe', 'beta-cafe-t', 'USD', 'Bob', 'bob@beta.test',
        '$argon2id$v=19$m=65536,t=3,p=4$test', 'Downtown', 'Europe/London');

    -- 4. Duplicate email (case-insensitive) is rejected.
    BEGIN
        PERFORM sys.auth_register_tenant('Gamma', 'gamma-t', 'USD', 'X', 'ALICE@alpha.test',
            '$argon2id$v=19$m=65536,t=3,p=4$test', 'Main', 'UTC');
        RAISE EXCEPTION 'FAIL 4: duplicate email accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL;
    END;

    -- 5. Plain-text passwords are refused.
    BEGIN
        PERFORM sys.auth_register_tenant('Delta', 'delta-t', 'USD', 'X', 'x@delta.test', 'hunter2', 'Main', 'UTC');
        RAISE EXCEPTION 'FAIL 5: non-argon2 password accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL;
    END;

    -- 6. No context => unauthenticated.
    BEGIN
        PERFORM * FROM app.branch_list();
        RAISE EXCEPTION 'FAIL 6: branch_list worked without context';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;

    -- Act as Alice (tenant A).
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id',   a.user_id::text,   true);

    -- 7. Alice sees only her branch.
    IF (SELECT count(*) FROM app.branch_list()) <> 1
       OR NOT EXISTS (SELECT 1 FROM app.branch_list() WHERE id = a.branch_id) THEN
        RAISE EXCEPTION 'FAIL 7: tenant A branch list is wrong';
    END IF;

    -- 8. Alice cannot read tenant B's branch: 404, not 403.
    BEGIN
        PERFORM * FROM app.branch_get(b.branch_id);
        RAISE EXCEPTION 'FAIL 8: cross-tenant branch read succeeded';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL;
    END;

    -- 9. Alice cannot update tenant B's branch.
    BEGIN
        PERFORM app.branch_update(b.branch_id, 1, 'Hacked', 'UTC', NULL, NULL, NULL, NULL, false, '{}', true);
        RAISE EXCEPTION 'FAIL 9: cross-tenant branch update succeeded';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL;
    END;

    -- 10. Forged context: Alice's user id + tenant B => no permissions (user not in tenant B).
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    BEGIN
        PERFORM * FROM app.branch_list();
        RAISE EXCEPTION 'FAIL 10: mismatched tenant/user context was accepted';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL;
    END;
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);

    -- 11. Trial plan allows 1 branch.
    BEGIN
        PERFORM app.branch_create('Second', 'UTC');
        RAISE EXCEPTION 'FAIL 11: plan branch limit not enforced';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL;
    END;

    -- 12. Optimistic concurrency.
    v_ver := app.branch_update(a.branch_id, 1, 'Main Hall', 'Asia/Karachi', NULL, NULL, 'Lahore', 'PK', false, '{}', true);
    IF v_ver <> 2 THEN RAISE EXCEPTION 'FAIL 12a: version did not increment'; END IF;
    BEGIN
        PERFORM app.branch_update(a.branch_id, 1, 'Stale', 'UTC', NULL, NULL, NULL, NULL, false, '{}', true);
        RAISE EXCEPTION 'FAIL 12b: stale version accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL;
    END;

    -- 13. The last branch cannot be archived.
    BEGIN
        PERFORM app.branch_archive(a.branch_id, 2);
        RAISE EXCEPTION 'FAIL 13: last branch archived';
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL;
    END;

    -- 14. Login + refresh rotation + reuse detection.
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id',   '', true);
    SELECT * INTO c FROM sys.auth_login_complete(a.user_id, true, h1, now() + interval '7 days', '127.0.0.1', 'test');
    IF c.tenant_id <> a.tenant_id OR NOT ('branch.manage' = ANY (c.permissions)) OR NOT c.all_branches THEN
        RAISE EXCEPTION 'FAIL 14a: login claims are wrong';
    END IF;
    PERFORM sys.auth_rotate_session(h1, h2, now() + interval '7 days', '127.0.0.1', 'test');   -- normal rotation
    -- Replaying the old token returns no claims (=> 401) and kills the family.
    IF EXISTS (SELECT 1 FROM sys.auth_rotate_session(h1, h3, now() + interval '7 days', '127.0.0.1', 'attacker')) THEN
        RAISE EXCEPTION 'FAIL 14b: refresh token replay accepted';
    END IF;
    IF EXISTS (SELECT 1 FROM sys.auth_rotate_session(h2, h3, now() + interval '7 days', '127.0.0.1', 'test')) THEN
        RAISE EXCEPTION 'FAIL 14c: family not revoked after reuse';
    END IF;

    -- 15. Lockout after 5 failed attempts.
    FOR i IN 1..5 LOOP
        PERFORM sys.auth_login_complete(b.user_id, false, NULL, NULL, '127.0.0.1', 'test');
    END LOOP;
    BEGIN
        PERFORM sys.auth_login_complete(b.user_id, true, h3, now() + interval '7 days', '127.0.0.1', 'test');
        RAISE EXCEPTION 'FAIL 15: locked account could log in';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
