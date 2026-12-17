-- =============================================================================
-- Platform realm isolation + password change. Run AS THE API ROLE
-- (dinecore_app). Leaves no data. Positive platform flows (create tenant,
-- invoices, reminders, email settings) are covered end-to-end over HTTP in
-- tools/e2e/api-flow.mjs, because they need a real signed-in admin.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; c record; r record;
    h1 bytea := sha256('t003-refresh-1'); h2 bytea := sha256('t003-refresh-2'); h3 bytea := sha256('t003-refresh-3');
    pw text := '$argon2id$v=19$m=65536,t=3,p=4$t003';
BEGIN
    -- 1. Platform tables are unreachable for the API role.
    BEGIN
        PERFORM 1 FROM core.platform_invoices LIMIT 1;
        RAISE EXCEPTION 'FAIL 1a: dinecore_app can read platform_invoices';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        PERFORM 1 FROM core.tenant_email_settings LIMIT 1;
        RAISE EXCEPTION 'FAIL 1b: dinecore_app can read tenant_email_settings';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- 2. Internal platform helpers are not callable.
    BEGIN
        PERFORM plat._invoice_create(gen_random_uuid(), 7, NULL);
        RAISE EXCEPTION 'FAIL 2a: _invoice_create callable';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        PERFORM plat._end_membership(gen_random_uuid(), 'x');
        RAISE EXCEPTION 'FAIL 2b: _end_membership callable';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- 3. Every plat.* entry point needs a real platform admin in context.
    BEGIN
        PERFORM plat.invoices_list(NULL, NULL, NULL, 10, 0);
        RAISE EXCEPTION 'FAIL 3a: invoices_list without context';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    PERFORM set_config('app.platform_admin_id', gen_random_uuid()::text, true);
    BEGIN
        PERFORM plat.plans_list();
        RAISE EXCEPTION 'FAIL 3b: plans_list with an unknown admin id';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    BEGIN
        PERFORM plat.admin_password_hash();
        RAISE EXCEPTION 'FAIL 3c: admin_password_hash with an unknown admin id';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    PERFORM set_config('app.platform_admin_id', '', true);

    -- 4. A signed-in restaurant owner is NOT a platform admin.
    SELECT * INTO a FROM sys.auth_register_tenant('T003 Grill', 't003-grill', 'USD', 'Tia', 'tia@t003.test', pw, 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    BEGIN
        PERFORM plat.tenant_create('Evil', 'evil-t003', 'USD', 'UTC', 'Main', 'E', 'e@t003.test', pw,
                                   now() + interval '1 day', 'starter', 'monthly', NULL);
        RAISE EXCEPTION 'FAIL 4a: tenant user created a tenant';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    BEGIN
        PERFORM plat.user_reset_password(a.user_id, pw, now() + interval '1 day');
        RAISE EXCEPTION 'FAIL 4b: tenant user reset a password through plat.*';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    BEGIN
        PERFORM plat.email_settings_secret(a.tenant_id);
        RAISE EXCEPTION 'FAIL 4c: tenant user read email secrets';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    BEGIN
        PERFORM plat.admin_change_password(pw, h3, now() + interval '1 day');
        RAISE EXCEPTION 'FAIL 4d: tenant user changed a platform password';
    EXCEPTION WHEN SQLSTATE 'DC401' THEN NULL;
    END;
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.user_id', '', true);

    -- 5. Self-registered tenants start on the trial with the owner as billing contact.
    SELECT * INTO c FROM sys.auth_login_complete(a.user_id, true, h1, now() + interval '1 day', NULL, 't003');
    IF c.must_change_password IS DISTINCT FROM false THEN RAISE EXCEPTION 'FAIL 5: new owner flagged for password change'; END IF;

    -- 6. Password change: needs an Argon2 hash, signs out old sessions, opens a new one.
    BEGIN
        PERFORM sys.auth_change_password(a.user_id, 'plain', h2, now() + interval '1 day', NULL, 't003');
        RAISE EXCEPTION 'FAIL 6a: plain-text password accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL;
    END;
    SELECT * INTO r FROM sys.auth_password_lookup(a.user_id);
    IF r.password_hash IS DISTINCT FROM pw THEN RAISE EXCEPTION 'FAIL 6b: password lookup'; END IF;
    SELECT * INTO c FROM sys.auth_change_password(a.user_id, pw || '-new', h2, now() + interval '1 day', NULL, 't003');
    IF c.user_id IS DISTINCT FROM a.user_id THEN RAISE EXCEPTION 'FAIL 6c: change returned no claims'; END IF;
    IF EXISTS (SELECT 1 FROM sys.auth_rotate_session(h1, h3, now() + interval '1 day', NULL, 't003')) THEN
        RAISE EXCEPTION 'FAIL 6d: old session survived a password change';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM sys.auth_rotate_session(h2, h3, now() + interval '1 day', NULL, 't003')) THEN
        RAISE EXCEPTION 'FAIL 6e: new session does not work';
    END IF;

    -- 7. No email provider configured => mailer falls back to the platform server.
    IF EXISTS (SELECT 1 FROM sys.tenant_email_config(a.tenant_id)) THEN
        RAISE EXCEPTION 'FAIL 7: unexpected email config';
    END IF;

    -- 8. Housekeeping runs without an admin.
    PERFORM sys.platform_subscriptions_refresh();

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
