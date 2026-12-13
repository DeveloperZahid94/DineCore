-- =============================================================================
-- Kitchen voice announcements. Run AS THE API ROLE. Leaves no data.
--   * defaults until a manager saves; version check; only safe placeholders
--   * another restaurant can neither read nor change them
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE a record; b record; d jsonb;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Voice Cafe', 'voice-cafe-t7', 'PKR', 'Vi', 'vi@t007.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T7', 'other-t7', 'USD', 'Bo', 'bo@t007.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);

    d := app.kitchen_voice_get(a.branch_id);
    IF (d->>'version')::int <> 0 OR d->>'template' NOT LIKE '%{table}%' THEN RAISE EXCEPTION 'FAIL 1: defaults %', d; END IF;

    BEGIN PERFORM app.kitchen_voice_save(a.branch_id, 0, true, 'Hello <script>', 'en-US', 1);
          RAISE EXCEPTION 'FAIL 2: unsafe template accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.kitchen_voice_save(a.branch_id, 0, true, 'Order {secret}', 'en-US', 1);
          RAISE EXCEPTION 'FAIL 3: unknown placeholder accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    BEGIN PERFORM app.kitchen_voice_save(a.branch_id, 0, true, 'Order {order}', 'en-US', 3);
          RAISE EXCEPTION 'FAIL 4: speed out of range accepted';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;

    d := app.kitchen_voice_save(a.branch_id, 0, true, 'Naya order {order}, table {table}: {items}', 'ur-PK', 0.9);
    IF d->>'lang' <> 'ur-PK' OR (d->>'version')::int <> 1 THEN RAISE EXCEPTION 'FAIL 5: save %', d; END IF;
    BEGIN PERFORM app.kitchen_voice_save(a.branch_id, 0, false, 'x {order}', 'en-US', 1);
          RAISE EXCEPTION 'FAIL 6: stale save accepted';
    EXCEPTION WHEN SQLSTATE 'DC409' THEN NULL; END;

    -- Guest voice: same row, same version; safe placeholders only.
    IF (app.kitchen_voice_get(a.branch_id)->'guest'->>'ready') NOT LIKE '%shortly%' THEN RAISE EXCEPTION 'FAIL 9: guest defaults'; END IF;
    BEGIN PERFORM app.guest_voice_save(a.branch_id, 1, true, 'Thanks {items}', 'Ready {order}', 'en-US');
          RAISE EXCEPTION 'FAIL 10: kitchen-only placeholder accepted for guests';
    EXCEPTION WHEN SQLSTATE 'DC400' THEN NULL; END;
    d := app.guest_voice_save(a.branch_id, 1, true, 'Shukriya! Order {order} bhej diya.', 'Order {order} aa raha hai.', 'en-IN');
    IF d->'guest'->>'lang' <> 'en-IN' OR (d->>'version')::int <> 2 OR d->>'lang' <> 'ur-PK' THEN
        RAISE EXCEPTION 'FAIL 11: guest save must not touch the kitchen voice %', d;
    END IF;

    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.kitchen_voice_get(a.branch_id); RAISE EXCEPTION 'FAIL 7: cross-tenant read';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.kitchen_voice_save(a.branch_id, 1, false, 'x {order}', 'en-US', 1); RAISE EXCEPTION 'FAIL 8: cross-tenant save';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    BEGIN PERFORM app.guest_voice_save(a.branch_id, 2, false, 'x', 'y', 'en-US'); RAISE EXCEPTION 'FAIL 12: cross-tenant guest voice';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
