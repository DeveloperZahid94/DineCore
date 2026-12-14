-- =============================================================================
-- Service staff. Run AS THE API ROLE. Leaves no data.
--   * nobody on shift: tables wait; starting a shift picks them up
--   * auto mode: lightest load first, never over someone's table limit
--   * a guest's call goes to their waiter; the guest sees who is coming
--   * ending a shift hands the tables to others
--   * manual mode: waiters take tables, only managers assign others
--   * performance report and attendance; another restaurant sees nothing
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    a record; b record; g record; r jsonb; v_area uuid; v_ali uuid; v_sara uuid; v_chef uuid; v_req uuid; v_s5 uuid;
    v_rand text := replace(gen_random_uuid()::text, '-', '');
    v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
    SELECT * INTO a FROM sys.auth_register_tenant('Service Cafe', 'service-cafe-t14', 'PKR', 'Sa', 'sa@t014.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    SELECT * INTO b FROM sys.auth_register_tenant('Other T14', 'other-t14', 'USD', 'Ob', 'ob@t014.test',
        '$argon2id$v=19$m=65536,t=3,p=4$x', 'Main', 'UTC');
    PERFORM set_config('app.tenant_id', a.tenant_id::text, true);
    PERFORM set_config('app.user_id', a.user_id::text, true);
    v_area := app.area_create(a.branch_id, 'Hall', 1);
    FOR i IN 1..5 LOOP
        PERFORM app.table_create(a.branch_id, v_area, 'T' || i, 4, 'qr14t' || i || '_' || v_rand || 'ab');
    END LOOP;
    r := app.staff_invite('ali@t014.test', 'Ali Khan', 'waiter', ARRAY[a.branch_id], sha256('t14-ali'), now() + interval '1 day');
    v_ali := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t14-ali'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('sara@t014.test', 'Sara Malik', 'waiter', ARRAY[a.branch_id], sha256('t14-sara'), now() + interval '1 day');
    v_sara := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t14-sara'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    r := app.staff_invite('chef@t014.test', 'Chef C', 'chef', ARRAY[a.branch_id], sha256('t14-chef'), now() + interval '1 day');
    v_chef := (r->>'userId')::uuid;
    PERFORM sys.auth_accept_invite(sha256('t14-chef'), '$argon2id$v=19$m=65536,t=3,p=4$y');
    PERFORM app.staff_set_capacity(v_ali, 2);
    IF (SELECT (x->>'capacity')::int FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'fullName' = 'Ali Khan') <> 2
       OR (SELECT (x->>'capacity')::int FROM jsonb_array_elements(app.staff_list()) x WHERE x->>'fullName' = 'Sara Malik') <> 4 THEN
        RAISE EXCEPTION 'FAIL 1: table limits';
    END IF;

    -- 1. Nobody on shift: the first table waits.
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join('qr14t1_' || v_rand || 'ab', sha256('t14-g1'));
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF jsonb_array_length(app.service_board(a.branch_id)->'unassigned') <> 1 THEN RAISE EXCEPTION 'FAIL 2: table should wait'; END IF;

    -- 2. Ali starts his shift and gets it.
    PERFORM set_config('app.user_id', v_ali::text, true);
    r := app.shift_start(a.branch_id);
    IF NOT (r->>'onShift')::boolean OR jsonb_array_length(r->'tables') <> 1 OR r->'tables'->0->>'tableLabel' <> 'T1' THEN
        RAISE EXCEPTION 'FAIL 3: shift start should pick up T1 %', r;
    END IF;
    PERFORM set_config('app.user_id', v_sara::text, true);
    PERFORM app.shift_start(a.branch_id);

    -- 3. Lightest load first; Ali (limit 2) is never given a third.
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join('qr14t2_' || v_rand || 'ab', sha256('t14-g2'));   -- Ali 1/2, Sara 0/4 -> Sara
    PERFORM sys.guest_join('qr14t3_' || v_rand || 'ab', sha256('t14-g3'));   -- Ali 1/2, Sara 1/4 -> Sara
    PERFORM sys.guest_join('qr14t4_' || v_rand || 'ab', sha256('t14-g4'));   -- Ali 1/2, Sara 2/4 -> tie, Ali waited longer
    PERFORM sys.guest_join('qr14t5_' || v_rand || 'ab', sha256('t14-g5'));   -- Ali full -> Sara
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF (SELECT string_agg(t->>'label' || '=' || split_part(t->'session'->>'waiterName', ' ', 1), ',' ORDER BY t->>'label')
          FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t) <> 'T1=Ali,T2=Sara,T3=Sara,T4=Ali,T5=Sara' THEN
        RAISE EXCEPTION 'FAIL 4: auto assignment %', (SELECT string_agg(t->>'label' || '=' || coalesce(t->'session'->>'waiterName', '-'), ',' ORDER BY t->>'label')
          FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t);
    END IF;

    -- 4. The guest at T1 calls; it goes to Ali, the guest sees his first name.
    SELECT * INTO g FROM sys.guest_resolve(sha256('t14-g1'));
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    v_req := app.guest_request('waiter', 'Help with the menu');
    IF app.guest_session()->'waiter'->>'name' <> 'Ali' THEN RAISE EXCEPTION 'FAIL 5: guest should see their waiter'; END IF;
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.guest_id', '', true);
    PERFORM set_config('app.user_id', v_ali::text, true);
    SELECT x INTO r FROM jsonb_array_elements(app.service_requests_list(a.branch_id)) x WHERE (x->>'id')::uuid = v_req;
    IF NOT (r->>'mine')::boolean OR (r->>'escalated')::boolean OR r->>'note' <> 'Help with the menu' THEN
        RAISE EXCEPTION 'FAIL 6: call routed to Ali %', r;
    END IF;
    PERFORM app.service_request_update(v_req, 'acknowledged');
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.session_id', g.session_id::text, true);
    PERFORM set_config('app.guest_id', g.guest_id::text, true);
    IF app.guest_session()->'openRequests'->0->>'comingName' <> 'Ali' THEN RAISE EXCEPTION 'FAIL 7: guest should see Ali is coming'; END IF;
    PERFORM set_config('app.session_id', '', true);
    PERFORM set_config('app.guest_id', '', true);

    -- 5. Ali ends his shift: Sara takes T1 (her 4th); T4 waits (handing over
    --    stays within limits; only a newly opened table may go over).
    PERFORM set_config('app.user_id', v_ali::text, true);
    r := app.shift_end('Done for the day');
    IF (r->>'onShift')::boolean THEN RAISE EXCEPTION 'FAIL 8: shift should end'; END IF;
    PERFORM set_config('app.user_id', a.user_id::text, true);
    r := app.service_board(a.branch_id);
    IF jsonb_array_length(r->'unassigned') <> 1 OR r->'unassigned'->0->>'label' <> 'T4'
       OR (SELECT t->'session'->>'waiterName' FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T1') <> 'Sara Malik'
       -- Ali is off shift but still listed, so a manager can give him a table.
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r->'assignable') x WHERE x->>'name' = 'Ali Khan' AND NOT (x->>'onShift')::boolean) THEN
        RAISE EXCEPTION 'FAIL 9: hand-over %', r;
    END IF;

    -- 6. Manual mode: a waiter may take a table, only a manager gives it to someone else.
    r := app.branch_assignment_set(a.branch_id, 'manual', 120);
    SELECT (t->'session'->>'id')::uuid INTO v_s5 FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T4';
    PERFORM set_config('app.user_id', v_sara::text, true);
    BEGIN PERFORM app.session_assign(v_s5, a.user_id); RAISE EXCEPTION 'FAIL 10: waiter assigned someone else';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    PERFORM app.session_assign(v_s5, v_sara);   -- a waiter may take a table (over their limit, by choice)
    PERFORM set_config('app.user_id', v_chef::text, true);
    BEGIN PERFORM app.session_assign(v_s5, v_chef); RAISE EXCEPTION 'FAIL 11: a chef took a table';
    EXCEPTION WHEN SQLSTATE 'DC403' THEN NULL; END;
    -- A manager gives T4 to Ali, who is off shift: that starts his shift.
    PERFORM set_config('app.user_id', a.user_id::text, true);
    PERFORM app.session_assign(v_s5, v_ali);
    IF (SELECT t->'session'->>'waiterName' FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t WHERE t->>'label' = 'T4') <> 'Ali Khan'
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.service_board(a.branch_id)->'staff') x WHERE x->>'name' = 'Ali Khan') THEN
        RAISE EXCEPTION 'FAIL 13: manager assignment should start Ali''s shift';
    END IF;

    -- 6b. Auto again, everyone full: a newly opened table still gets a waiter (over a limit).
    PERFORM app.branch_assignment_set(a.branch_id, 'auto', 90);
    PERFORM app.table_create(a.branch_id, v_area, 'T6', 2, 'qr14t6_' || v_rand || 'ab');
    PERFORM app.table_create(a.branch_id, v_area, 'T7', 2, 'qr14t7_' || v_rand || 'ab');
    PERFORM set_config('app.user_id', '', true);
    PERFORM sys.guest_join('qr14t6_' || v_rand || 'ab', sha256('t14-g6'));
    PERFORM sys.guest_join('qr14t7_' || v_rand || 'ab', sha256('t14-g7'));
    PERFORM set_config('app.user_id', a.user_id::text, true);
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(app.floor(a.branch_id)->'tables') t
                WHERE t->>'label' IN ('T6', 'T7') AND t->'session'->>'waiterId' IS NULL) THEN
        RAISE EXCEPTION 'FAIL 13b: a new table waited although waiters were on shift';
    END IF;

    -- 7. Performance and attendance.
    r := app.report_staff(a.branch_id, v_today, v_today);
    SELECT x INTO g FROM jsonb_array_elements(r->'people') x WHERE x->>'name' = 'Ali Khan';
    IF (SELECT (x->>'answered')::int FROM jsonb_array_elements(r->'people') x WHERE x->>'name' = 'Ali Khan') <> 1
       OR (SELECT (x->>'tables')::int FROM jsonb_array_elements(r->'people') x WHERE x->>'name' = 'Sara Malik') < 3
       OR (r->'totals'->>'calls')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL 14: performance %', r;
    END IF;
    r := app.shifts_list(a.branch_id, v_today, v_today);
    IF jsonb_array_length(r->'shifts') <> 3 OR (r->>'onShiftNow')::int <> 2 THEN RAISE EXCEPTION 'FAIL 15: attendance %', r; END IF;

    -- 8. Another restaurant sees and changes nothing.
    PERFORM set_config('app.tenant_id', b.tenant_id::text, true);
    PERFORM set_config('app.user_id', b.user_id::text, true);
    BEGIN PERFORM app.service_board(a.branch_id); RAISE EXCEPTION 'FAIL 16: cross-tenant board';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.session_assign(v_s5, NULL); RAISE EXCEPTION 'FAIL 17: cross-tenant assign';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.shift_start(a.branch_id); RAISE EXCEPTION 'FAIL 18: cross-tenant shift';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.shift_start_for(v_ali, b.branch_id); RAISE EXCEPTION 'FAIL 19: cross-tenant person';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    BEGIN PERFORM app.staff_set_capacity(v_ali, 9); RAISE EXCEPTION 'FAIL 20: cross-tenant capacity';
    EXCEPTION WHEN SQLSTATE 'DC404' THEN NULL; END;
    IF jsonb_array_length(app.report_staff(NULL, v_today, v_today)->'people') <> 0 THEN RAISE EXCEPTION 'FAIL 21: leak'; END IF;

    RAISE NOTICE 'ALL CHECKS PASSED';
END $$;

ROLLBACK;
